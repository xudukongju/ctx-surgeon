# ctx-surgeon

**面向 Claude Code、Codex CLI 与 Kiki 的本地 Context X 光诊断台、Dual-TTL 缓存断崖取证器、Subagent 成本归因树、多会话 Fleet 巡检、Turn-0 静态税体检、外科手术裁剪器与匿名 HTML / GitHub Issue Markdown 取证报告。**

100% 本地运行（仅监听 `127.0.0.1`）· 零 API Key · 零云端上传 · 零运行时 npm 依赖 · 纯 Node.js ≥20 ESM

[![npm version](https://img.shields.io/npm/v/ctx-surgeon.svg)](https://www.npmjs.com/package/ctx-surgeon) [![CI](https://github.com/xudukongju/ctx-surgeon/actions/workflows/ci.yml/badge.svg)](https://github.com/xudukongju/ctx-surgeon/actions/workflows/ci.yml) [![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)

[English README](./README.md) · [更新日志](./CHANGELOG.md) · [安全策略](./SECURITY.md)

![ctx-surgeon 本地 Context X 光与 Prompt-Cache 缓存断崖诊断台](./docs/preview-light.png)

---

## 为什么需要 ctx-surgeon？

长时间的 Coding Agent 会话往往在真正撞上上下文上限之前就已经明显变贵、变慢、忘约束。绝大多数浪费藏在终端看不见的 JSONL 日志、子代理日志与静态配置里：

1. **Prompt-Cache 缓存断崖与 1h → 5m 静默降级**：离开 6 分钟触发 5 分钟 TTL 过期、1h 缓存静默退化回 5m 写入、无征兆前缀失效、中途切模型或自动压缩，都会把 90%+ 的热缓存瞬间打回 0%，让数万 Token 以非缓存单价重新计算。
2. **隐形子代理税（Hidden Subagent Tax）**：主会话派生出的 Claude Code 子代理日志（`<sessionId>/subagents/agent-*.jsonl`）常因模型漂移（如 Sonnet 主会话拉起 Opus 子代理）、扇出失控或冷缓存（命中率 <25%）悄悄吃掉整棵任务树 30%～60% 的费用。
3. **Turn-0 静态上下文税（Static Context Tax）**：永远加载的 `CLAUDE.md` / `AGENTS.md` 规则文件、全局 Skill 清单与几十个 MCP Server Schema，在第一轮提问前就先吃掉 10%～25% 的上下文窗口。
4. **巨型工具输出（Giant Tool Outputs）**：一条未截断的测试日志、打包 stats JSON 或命令输出动辄吃掉 10k–40k tokens，并在后续每一轮持续占位。
5. **重复文件读取（Repeated File Reads）**：同一个源码文件在多次修改与压缩之间被反复读取 3～10 次，旧副本白白消耗预算。
6. **压缩断崖与尖刺（Compaction / Context Cliffs）**：自动压缩边界或单步 Token 激增让早期关键约束被挤掉，却留下大段低价值噪声。
7. **排查结果难以对外分享**：想把会话膨胀、缓存降级或子代理开销发到 GitHub Issue、PR 或技术讨论，却不敢直接贴含业务代码、本机路径和凭据的原始日志。

`ctx-surgeon` 在一个零依赖 CLI 与本地可视化工作台里集成八大核心能力：
- **Context X 光诊断**：流式拆解 Token 构成与火焰条，动态识别 `200k` / `1M` 窗口，三端流式分片严格去重零重复计数（实测 150MB+ 大日志秒开不 OOM）。
- **Dual-TTL Prompt-Cache 缓存断崖取证**：逐条 usage record 命中率曲线 + 5m / 1h 双轨缓存写入成本拆解 + 2026 模型公开参考价目 + 严格基于可观测证据的根因归因（`COMPACTION_RESET`、`MODEL_SWITCH`、`TTL_SILENT_DOWNGRADE_1H_TO_5M`、`TTL_GAP_1H`、`TTL_GAP_5M`、`UNEXPLAINED_PREFIX_BREAK`）。
- **Subagent 成本与缓存归因树**：自动聚合同会话子代理日志，计算 Token 与参考美元双口径 **Hidden Subagent Tax %**，确定性告警 `SUBAGENT_MODEL_DRIFT`、`SUBAGENT_FANOUT_SPIKE`、`SUBAGENT_COLD_CACHE`。
- **多会话 Fleet 巡检汇总**：纯只读按近 7 天 / 30 天汇总三端全部会话的缓存命中率、断崖分布、1h→5m 静默降级次数、子代理税率与 Top 问题会话。
- **Turn-0 静态上下文税体检**：全只读、零凭据泄漏扫描指令文件、Skills 与 MCP 配置，给出精简建议。
- **外科手术安全 Fork 裁剪**：按条将毒瘤工具输出折叠为单行可追踪占位，自动修补 `parentUuid` 链，原文件零改动。
- **跨 Agent 自动脱敏接力包**：一键导出适配 Claude Code / Codex CLI / Markdown 的接力提示。
- **匿名 HTML 取证卡与 GitHub Issue Markdown**：100% 离线无脚本 HTML 战报与带 Unicode Sparkline 的脱敏 Markdown 报告，支持工作台一键复制。

---

## 30 秒快速上手

只需 Node.js ≥20，直接通过 `npx` 一行运行（零依赖、免编译）：

```bash
# 1. 启动本地可视化手术台（仅绑定 127.0.0.1；加 --demo 立即进入完整演示）
npx ctx-surgeon
npx ctx-surgeon --demo

# 或全局安装一次，之后直接使用短命令 `ctx-surgeon`：
npm install -g ctx-surgeon

# 2. 扫描本机所有 Claude Code / Codex CLI / Kiki 会话（默认自动聚合子代理计数）
ctx-surgeon scan --limit 20

# 3. 终端 X 光拆解单个会话（含 Dual-TTL 与 Subagent 成本树）
ctx-surgeon inspect ~/.claude/projects/<project>/<session-id>.jsonl --tree
ctx-surgeon inspect --demo --tree

# 4. 专项运行 Dual-TTL Prompt-Cache 缓存断崖根因取证
ctx-surgeon cache ~/.codex/sessions/2026/.../rollout-*.jsonl

# 5. 全只读汇总近 7 天 / 30 天跨三端 Fleet 健康度
ctx-surgeon summary --days 7
ctx-surgeon summary --days 30 --md

# 6. 体检当前仓库的 Turn-0 静态上下文税（指令文件 / Skills / MCP）
ctx-surgeon preflight .

# 7. 导出匿名 HTML 取证卡，或直接输出可贴 GitHub Issue 的脱敏 Markdown 报告
ctx-surgeon report ~/.claude/projects/<project>/<session-id>.jsonl --out autopsy.html
ctx-surgeon report --demo --format md

# 8. 安全 Fork 裁剪一份干净会话（默认绝不改动原文件）
ctx-surgeon trim ~/.claude/projects/<project>/<session-id>.jsonl --gt 5000 --dedupe-reads --fork

# 9. 导出自动脱敏的跨 Agent 接力包（支持 claude / codex / markdown）
ctx-surgeon handoff ~/.codex/sessions/2026/.../rollout-*.jsonl --to claude --out handoff.md
```

本机暂时没有会话日志？运行 `npx ctx-surgeon --demo`（或点击顶栏 **Load Demo**），5 秒即可体验完整火焰条、交互式 Dual-TTL Cache Cliffs SVG 曲线、Subagents 归因树页签、Turn-0 体检、实时预算对比、接力包、HTML 取证卡与一键 **Copy Issue Markdown**。

### 匿名可分享单文件 HTML 取证卡

![ctx-surgeon 匿名单文件 HTML 取证卡预览](./docs/preview-report.png)

---

## 三端能力矩阵（Agent Capability Matrix）

| Agent | 默认扫描路径 | X 光与毒瘤检测 | Dual-TTL 缓存断崖取证 | Subagent 归因树 | 写回裁剪（`--fork` / `--in-place`） | 接力包 / HTML / Issue MD | 永久归档快照 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| **Claude Code** | `~/.claude/projects/**/*.jsonl` | 完整支持（动态识别 `200k` / `1M` 窗口） | 完整支持（5m / 1h 拆分、1h→5m 静默降级、流式严格去重） | **完整支持**（`<sessionId>/subagents/*.jsonl` 聚合 + 三类告警） | **支持**（安全 Fork 生成新 UUID 并修补 `parentUuid` 链；原地必生 `.bak`） | 支持 | 支持 |
| **Codex CLI** | `~/.codex/sessions/**/*.jsonl`, `~/.codex/archived_sessions/*.jsonl` | 完整支持（流式解析，160MB+ 实测） | 完整支持（单次 `token_usage_record`/`last_token_usage` 严格去重） | 单会话 | **支持**（同目录生成 `rollout-<ts>-<new-uuid>.jsonl`；原地必生 `.bak`） | 支持 | 支持 |
| **Kiki** | `~/.kiki/homes/*/sessions/**/agents/*/wire.jsonl` | 完整支持（`loop_event`、`apply_compaction`、`usage.record`） | 完整支持（兼容 camelCase `usage.record` 与 snake_case `StatusUpdate` 严格去重及压缩/切模型事件） | 单会话 | **刻意禁用*** | 支持 | 支持 |

\* **为什么对 Kiki 刻意禁用写回裁剪？** Kiki 的 `wire.jsonl` 是严格追加式事件溯源（event-sourced）日志，直接覆写或删改历史事件体存在状态重放不一致风险。`ctx-surgeon` 显式声明 `capabilities.forkTrim = false`，绝不假装覆写，而是完整提供只读 X 光诊断、Prompt-Cache 缓存断崖取证、跨 Agent 接力包、匿名 HTML / Markdown 取证报告、Fleet 汇总与 SHA-256 永久归档快照。

---

## 同类工具定位对比

| 工具 | 核心定位 | 多 Agent（Claude + Codex + Kiki） | Dual-TTL 缓存断崖取证 | Subagent 归因树与隐形税 | Turn-0 静态税体检 | 单条外科 Fork 裁剪 | 匿名 HTML / Issue MD | 运行时依赖 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| **`ctx-surgeon`** | **Context X 光 + Dual-TTL 断崖 + Subagent 树 + Fleet 巡检 + 外科 Fork** | **支持三端** | **支持**（含 1h→5m 降级） | **支持**（三类告警） | **支持**（全只读） | **支持**（安全 Fork / `.bak`） | **支持**（匿名离线） | **0** |
| `ccusage` | 账单与 Token 用量统计 | Claude / Codex 计费 | 不支持 | 不支持 | 不支持 | 不支持 | 不支持 | 多依赖 |
| `claude-code-log` | JSONL 转可读 HTML / Markdown | Claude Code | 不支持 | 不支持 | 不支持 | 不支持 | 原始对话导出 | Python 依赖 |
| `claude-prune` | 按规则批量精简 Claude 会话 | Claude Code | 不支持 | 不支持 | 不支持 | 粗粒度规则清理 | 不支持 | Node 依赖 |

---

## 安全与隐私承诺

完整安全模型见 [SECURITY.md](./SECURITY.md)。核心护栏包括：
- **严格回环与跨站防护**：Web 服务仅绑定 `127.0.0.1`，全部请求校验 `Host` / `Origin` / `Sec-Fetch-Site` 与常量时间比对的每会话随机 `X-Ctx-Surgeon-Token`；HTTP 端禁止客户端传入 `dir` / `outPath` / `inPlace` / `archiveDir`（含 `/api/sessions` 与 `/api/summary`），会话与预检 API 严格限制在白名单目录内，越界路径一律返回 `403`。
- **Turn-0 体检全只读零泄密**：解析 MCP 配置时仅提取 Server 名称与传输类型，绝不读取或输出 `env`、`headers`、`Authorization`、API Key 或 Token。
- **匿名无脚本取证报告**：HTML 取证卡与 GitHub Issue Markdown 报告默认严格脱敏，绝不导出原始对话正文与代码片段，自动脱敏本机路径/邮箱/凭据，且零外链、零 `<script>`、全字段严格转义防 XSS。
- **原子校验写回**：裁剪输出先流式写临时文件并逐行 `JSON.parse` 校验后再原子替换；默认 Fork 模式原文件字节零改动，显式 `--in-place` 必先生成并校验 `.bak` 备份（请勿对正在活跃追加写入的会话执行 `--in-place`）。

---

## 本地开发与测试

```bash
git clone https://github.com/xudukongju/ctx-surgeon.git
cd ctx-surgeon
npm test
node ./bin/ctx-surgeon.mjs ui --demo
```

仅需 Node.js `>=20.0.0`，无需 `npm install`。

## 开源协议

[MIT](./LICENSE)
