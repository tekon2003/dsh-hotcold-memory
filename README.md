# 分层记忆（dsh-hotcold-memory）

[![ci](https://github.com/tekon2003/dsh-hotcold-memory/actions/workflows/ci.yml/badge.svg)](https://github.com/tekon2003/dsh-hotcold-memory/actions/workflows/ci.yml)
[![release](https://img.shields.io/github/v/release/tekon2003/dsh-hotcold-memory)](https://github.com/tekon2003/dsh-hotcold-memory/releases)
[![license](https://img.shields.io/github/license/tekon2003/dsh-hotcold-memory)](LICENSE)

给 DeepSeek Harness 的「热/冷」分层伙伴记忆插件：**全量归档 → 逐级降温 → 只注入预算内热记忆 → 只在用户给出线索时召回冷库**。

它想做对两件事：

1. **不失忆**：每轮对话原样进归档；人、地点、物件、时间、未完成的事都有索引，用户提起就能翻出来。
2. **省 token**：真正进入模型请求的只有一段 ≤1600 token 的热快照；变冷的内容从**真实请求**里被移走（走 DSH 合法的 session surface 事务），而不是只在界面上折叠。

> 设计来自视频《解决大肥鱼AI失忆问题，给它完整的童年，节省token》（Companion-AI-Memory-Context-Token-Optimization）。本插件是它在 DSH 上的独立实现，可单独安装、也可打包分享。

## 对应视频里的规则

| 视频规则 | 这里的实现 |
| --- | --- |
| 每轮原样归档 | `$DSH_HOME/companion-memory/archive/<sessionId>.jsonl`，一轮一行 |
| 细节 → 摘要 → 冷库，且从真实请求移除 | `lib/heat.js` 负责降温；`lib/shrink.js` 落地 checkpoint（`compaction/start → summary → replace → end`） |
| 只认用户线索召回 | 只有用户输入才触发召回；寒暄、工具输出、模型自己回忆都不触发 |
| 线索模糊先反问 | 「你还记得那个事吗」→ 快照里加一行「先问清楚是哪一个」 |
| 只数有效用户提及 | 只把 `source.kind === 'user'` 的消息计入热度与提及次数 |
| 固定预算、不可挪用 | 分块独立打包，用不满就留白 |
| 连续性（语气 / 未完成的事） | `continuity.focus / openThreads / tone`，最近几条细节跨天保留 |
| 冷库不按新旧衰减 | 召回打分只看线索重合，不看年龄 |

## 安装

四种方式，任选其一。装完**需要重启 DSH** 才会加载新代码（替换已安装插件时代码不会热更）。

**A. 从 GitHub 安装（推荐）**

```bash
dsh plugin --profile <profile> add github:tekon2003/dsh-hotcold-memory
```

或者在 DSH 的 `plugin_manager` 里 `install_bundle`，`target` 填 `github:tekon2003/dsh-hotcold-memory`。仓库里没有构建步骤，装上即用。

**B. 从本地目录安装（开发/自用）**

在 DSH 里用 `plugin_manager` 的 `install_bundle`，`target` 填这个包的绝对路径，例如：

```
E:\AI\DSH\default-workspace\dsh-hotcold-memory
```

也可以打开 **Plugins** 页面 → **Add plugin** → 选择本地目录。

**C. 从 tarball 安装（分享给别人时最省事）**

```bash
npm pack                    # 生成 dsh-hotcold-memory-0.3.0.tgz
```

把 `.tgz` 发给对方，对方用 `install_bundle` 指向该文件即可（本机已实测可用：装好后 `name` 为 `dsh-hotcold-memory@0.3.0`，配置 schema 也被 Host 正常读取）。如果你的 DSH 版本不接受 tarball，解压后按方式 B 安装目录。

**D. 从 npm 安装（发布之后）**

```bash
npm login
npm publish --access public     # 只有包作者需要执行
```

对方 `install_bundle` 的 `target` 写 `dsh-hotcold-memory@0.3.0` 即可。

> 不要手改 profile 的 `package.json` / `cordis.patch.yml`：`install_bundle` 会完成依赖与 bundle 选择。

## 使用

- `/memory`：条目数（detail / summary / cold）、固定事实数量、本次注入估算 token、缩容状态、数据目录。
- `/memory dump`：看最近 5 条归档。
- `/memory rebuild`：用归档重建派生缓存（状态文件损坏时用）。

平时不需要操作：插件会自己归档、降温、在每一步把快照注入系统提示。记忆块你（用户）看不到，模型也不会复述它。

## 预算

| 块 | token 上限 | 条数上限 |
| --- | --- | --- |
| 固定事实（名字/住处/喜好…） | 160 | 4 |
| 相关记忆（含连续性） | 960 | 8（同主题 ≤2） |
| 线索召回 | 480 | 3 |
| **合计** | **1600** | — |

token 估算：`ceil(中文 1.0 + 其它 0.28)`，每条渲染再加约 3 token 缩进开销。分块按上限打包，用不满不借给别的块。

## 配置

所有键都有默认值，按需在 `cordis.patch.yml` 的 `config` 里覆盖；安装后也可以在设置界面看到同一份 schema（`export const Config`）。

```yaml
enabled: true
dataDir: ''              # 留空 = $DSH_HOME/companion-memory
contextOrder: 100
budget: { total: 1600, facts: 160, factsMax: 4, active: 960, activeMax: 8, perTopic: 2, recall: 480, recallMax: 3 }
lifecycle: { summarizeTurns: 8, coldTurns: 30, coldHeat: 0.2, recencyTurns: 24, mentionNorm: 8, archiveMax: 5000 }
continuity: { enabled: true, maxItems: 3, versionsMax: 3 }
recall: { enabled: true, minScore: 0.35, askClarify: true, aliases: [] }
proactive: { enabled: false, moodWords: [] }
capture: { maxChars: 4000, toolOutputs: false, sessions: main }
shrink: { mode: auto, triggerTokens: 16000, retainTokens: 4000, checkpointMaxChars: 600 }
debug: false
```

几个常用的：

- `budget.*`：嫌记忆太多/太少，就调这些上限（总预算默认 1600）。
- `lifecycle.coldTurns`：旧事多久进冷库（默认 30 轮）。
- `recall.aliases`：给地点/人物加常用叫法，提高召回命中。
- `proactive.enabled`：主动模式（情绪低落时主动提一件旧事），默认关闭。
- `shrink.mode`：`auto` / `off` / `force`，见下一节。

## 独立运行

本插件**自己完成压缩，不依赖任何其他插件**：超过 `shrink.triggerTokens` 后，它会把较早的对话通过 DSH 的 session-surface checkpoint 事务（`compaction/start → summary → user/message 替换 → end`）真正移出下一次模型请求，再把这些内容的记忆摘要留在系统提示里。

`shrink.mode` 的三种取值：

| 值 | 行为 |
| --- | --- |
| `auto`（默认） | 只要没有别的 *DSH compaction provider* 在跑，就自己落地 checkpoint；装了 billion-context 也不会再让位，只在 `/memory` 里给一条提示 |
| `off` | 从不缩容，只做归档 / 注入 / 召回（升级前的老行为） |
| `force` | 即使检测到别的 DSH 压缩实现也照样落地（调试用） |

和 billion-context 的关系：它不是 DSH 的 compaction provider，而是直接改写请求体的 wire 级压缩器。两者同时压缩时建议**只保留一个**——想用本插件完成省 token，就关掉 billion-context；想留着它，就把 `shrink.mode` 设成 `off`，由它负责压缩、本插件只负责记忆。两者都开着可能触发它的「compression conflict」提示，但不影响归档与召回。

## 数据与隐私

- 默认目录：`$DSH_HOME/companion-memory/`（Windows 一般是 `E:\AI\dsh-home\companion-memory`）。
  - `state.json`：派生缓存（事实、连续性、记忆条目、水位）。
  - `archive/<sessionId>.jsonl`：原始归档，一轮一行。
- 不上传、不联网，纯本地；密钥样式的内容入库前会脱敏（`sk-*`、Bearer、长 hex 串等）。
- 删除该目录即清空全部记忆；`/memory rebuild` 可以从归档重建缓存。

## 开发与验证

```bash
node test/memory.test.js     # 单测（当前 19 个）
node test/simulate.mjs       # 用假 Host 跑一遍 capture → 注入 → /memory
npm pack --dry-run           # 核对打包内容
```

已验证：26/26 单测通过（`node test/memory.test.js`）；tarball 安装后 Host 读到 `dsh-hotcold-memory@0.3.2`；安装后在真实会话里看到注入块生效，并据此抓到并修掉了「自污染」循环（见下）。

### 关于合成消息（0.3.2）

注入的记忆块、人格/时间前言、压缩归档前言都带着 `source.kind == 'user'`，只靠来源判断会把它们当用户发言重新归档，形成「还没完：- 还没完：」套娃，并且把人格设定当成记忆。0.3.2 起 `capture` 会先过 `isSyntheticUserText()`，命中直接跳过；`state.json` 载入时自动做一次幂等净化；`rebuild` 重放 archive 时同样跳过这些记录。

注意：`node --test` 在本机沙箱里会因 spawn 限制报 `EPERM`，直接跑测试文件即可（同进程 runner）。

## 卸载

`plugin_manager` 的 `remove_bundle`，目标填包名 `dsh-hotcold-memory`。卸载不会删除 `companion-memory` 数据目录，需要的话手动删。

## 已知限制

- token 是启发式估算，不是真实分词器计数。
- 实体是正则启发式（人/地/物/时间），不会做语义向量召回。
- 召回只看线索重合，不做跨语言、近义改写。
- 记忆只在本机，不跨设备同步。

## English quickstart

`dsh-hotcold-memory` adds hot/cold layered memory to DeepSeek Harness: archive every turn, cool old events down, inject a budgeted <=1600-token snapshot, and recall cold memories only when the user gives a cue.

Install: point `plugin_manager` `install_bundle` at this directory, at the `npm pack` tarball, or at `dsh-hotcold-memory@0.3.0` after publishing. Restart DSH to load the new code. Then use `/memory`, `/memory dump`, `/memory rebuild`. Data stays local under `$DSH_HOME/companion-memory`.
