# Changelog

## 0.3.0

独立运行版本：

- **不再因为 billion-context 而跳过缩容**：`shrink.mode: auto` 只在检测到真正的 DSH compaction provider 时让位；wire 级压缩器（billion-context）只产生一条 `/memory` 提示，不再阻止本插件自己落地 checkpoint。
- `shrinkDecision()` 成为纯函数：`auto / off / force` 三种路径都可单测。
- `lib/shrink.js` 不再硬依赖核心包：`@deepseek-ai/dsh-compaction` 不可用时用本地工具配对检查（按 `tool/call` 与 `tool/result` 数量判断切点是否安全），`@deepseek-ai/dsh-llm` 不可用时用本地 user message 构造。
- 修复事务安全：checkpoint 过大的校验提前到 append 之前；summary/replace 抛错时会补一个 `compaction/end` 释放锁，不会把后续缩容永久锁死。
- 测试 14 → 19：决策路径、配对回退、四段事务顺序、失败释放锁。

## 0.2.0

可分享版本：

- 包名改为 `dsh-hotcold-memory`，去掉 `private`，声明 `icon`、`license: MIT`、`scripts`，`files` 收入 `docs/` 与 `LICENSE`。
- 新增 `export const Config`：全部配置项成为带默认值与说明的 schema，可在设置界面查看/校验；`schemastery` 不可用时自动退化（插件照常加载）。
- 新增插件详情页：`locale/*.json` 的 `meta.detail` 指向 `docs/DETAIL.md` / `docs/DETAIL.zh.md`，配一张 640×300 无文字示意图 `docs/preview.svg`。
- 新增 `LICENSE`、`CHANGELOG.md`、`.gitignore`；README 改为分享版（安装三种方式、配置表、隐私与卸载）。
- 清理未使用的顶层配置 `scope`；新增回归测试：`normalizeConfig({})` 与 `DEFAULTS` 一致。

## 0.1.0

- 初版：全量归档、细节/摘要/冷库三级降温、1600 token 预算快照、仅按用户线索的冷库召回、`/memory` 命令、可选的合法 surface checkpoint 缩容。
- 13 个单元测试 + 本地模拟 Host 的端到端脚本 `test/simulate.mjs`。
