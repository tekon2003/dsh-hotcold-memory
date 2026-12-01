# Changelog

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
