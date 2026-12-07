# ctx-surgeon

**面向 Claude Code、Codex CLI 与 Kiki 的本地 Context X 光诊断台、Prompt-Cache 缓存断崖取证器、Turn-0 静态上下文税体检、外科手术裁剪器与匿名可分享 HTML 取证卡。**

100% 本地运行（仅监听 `127.0.0.1`）· 零 API Key · 零云端上传 · 零运行时 npm 依赖 · 纯 Node.js ≥20 ESM

[![npm version](https://img.shields.io/npm/v/ctx-surgeon.svg)](https://www.npmjs.com/package/ctx-surgeon) [![CI](https://github.com/xudukongju/ctx-surgeon/actions/workflows/ci.yml/badge.svg)](https://github.com/xudukongju/ctx-surgeon/actions/workflows/ci.yml) [![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)

[English README](./README.md) · [安全策略](./SECURITY.md)

![ctx-surgeon 本地 Context X 光与 Prompt-Cache 缓存断崖诊断台](./docs/preview-light.png)

---

## 为什么需要 ctx-surgeon？

长时间的 Coding Agent 会话往往在真正撞上上下文上限之前就已经明显变贵、变慢、忘约束。绝大多数浪费藏在终端看不见的 JSONL 日志与静态配置里：

1. **Prompt-Cache 缓存断崖（Cache Cliffs）**：离开 6 分钟触发 5 分钟 TTL 过期、无征兆前缀失效、中途切模型或自动压缩，都会把 90%+ 的热缓存瞬间打回 0%，让数万 Token 以非缓存单价重新计算。
2. **Turn-0 静态上下文税（Static Context Tax）**：永远加载的 `CLAUDE.md` / `AGENTS.md` 规则文件、全局 Skill 清单与几十个 MCP Server Schema，在第一轮提问前就先吃掉 10%～25% 的上下文窗口。
3. **巨型工具输出（Giant Tool Outputs）**：一条未截断的测试日志、打包 stats JSON 或命令输出动辄吃掉 10k–40k tokens，并在后续每一轮持续占位。
4. **重复文件读取（Repeated File Reads）**：同一个源码文件在多次修改与压缩之间被反复读取 3～10 次，旧副本白白消耗预算。
5. **压缩断崖与尖刺（Compaction / Context Cliffs）**：自动压缩边界或单步 Token 激增让早期关键约束被挤掉，却留下大段低价值噪声。
6. **排查结果难以对外分享**：想把会话膨胀或缓存失效的原因发到 Issue、PR 或技术讨论，却不敢直接贴含业务代码和凭据的原始日志。

`ctx-surgeon` 在一个零依赖 CLI 与本地可视化工作台里集成六大核心能力：
- **Context X 光诊断**：流式拆解 Token 构成与火焰条（实测 150MB+ 大日志秒开不 OOM）。
- **Prompt-Cache 缓存断崖取证**：逐条 usage record（模型调用）命中率曲线 + 严格基于可观测证据的根因归因（`COMPACTION_RESET`、`MODEL_SWITCH`、`TTL_GAP_1H`、`TTL_GAP_5M`、`UNEXPLAINED_PREFIX_BREAK`；`T#` 为单次模型调用 usage 记录粒度，`gap` 为相邻 usage 记录墙钟间隔）。
- **Turn-0 静态上下文税体检**：全只读、零凭据泄漏扫描指令文件、Skills 与 MCP 配置，给出精简建议。
- **外科手术安全 Fork 裁剪**：按条将毒瘤工具输出折叠为单行可追踪占位，原文件零改动。
- **跨 Agent 自动脱敏接力包**：一键导出适配 Claude Code / Codex CLI / Markdown 的接力提示。
- **匿名单文件 HTML 取证卡**：100% 离线、零外部资源、零 `<script>`、不导出任何私密对话正文的可视化战报。

---

## 30 秒快速上手

只需 Node.js ≥20，直接通过 `npx` 一行运行（零依赖、免编译）：

```bash
# 1. 启动本地可视化手术台（仅绑定 127.0.0.1）
npx ctx-surgeon

# 或全局安装一次，之后直接使用短命令 `ctx-surgeon`：
npm install -g ctx-surgeon

# 2. 扫描本机所有 Claude Code / Codex CLI / Kiki 会话
ctx-surgeon scan --limit 20

# 3. 终端 X 光拆解单个会话（含毒瘤与 Prompt-Cache 缓存摘要）
ctx-surgeon inspect ~/.claude/projects/<project>/<session-id>.jsonl

# 4. 专项运行 Prompt-Cache 缓存断崖根因取证
ctx-surgeon cache ~/.codex/sessions/2026/.../rollout-*.jsonl

# 5. 体检当前仓库的 Turn-0 静态上下文税（指令文件 / Skills / MCP）
ctx-surgeon preflight .

# 6. 导出匿名、离线、无脚本的可分享单文件 HTML 取证卡
ctx-surgeon report ~/.claude/projects/<project>/<session-id>.jsonl --out autopsy.html

# 7. 安全 Fork 裁剪一份干净会话（默认绝不改动原文件）
ctx-surgeon trim ~/.claude/projects/<project>/<session-id>.jsonl --gt 5000 --dedupe-reads --fork

# 8. 导出自动脱敏的跨 Agent 接力包（支持 claude / codex / markdown）
ctx-surgeon handoff ~/.codex/sessions/2026/.../rollout-*.jsonl --to claude --out handoff.md
```

本机暂时没有会话日志？运行 `npx ctx-surgeon` 后点击顶栏 **Load Demo**，5 秒即可体验完整火焰条、交互式 Cache Cliffs SVG 曲线、Turn-0 体检、实时预算对比、接力包与 HTML 取证卡导出。

### 匿名可分享单文件 HTML 取证卡

![ctx-surgeon 匿名单文件 HTML 取证卡预览](./docs/preview-report.png)

---

## 三端能力矩阵（Agent Capability Matrix）

| Agent | 默认扫描路径 | X 光与毒瘤检测 | Prompt-Cache 缓存断崖取证 | 写回裁剪（`--fork` / `--in-place`） | 跨 Agent 接力包 | HTML 取证卡 | 永久归档快照 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| **Claude Code** | `~/.claude/projects/**/*.jsonl` | 完整支持 | 完整支持（`input_tokens`、`cache_read`、`cache_creation`，流式分片去重） | **支持**（安全 Fork 生成新 UUID 并修补 `parentUuid` 链；原地必生 `.bak`） | 支持 | 支持 | 支持 |
| **Codex CLI** | `~/.codex/sessions/**/*.jsonl`, `~/.codex/archived_sessions/*.jsonl` | 完整支持（流式解析，160MB+ 实测） | 完整支持（区分单次 `token_usage_record`/`last_token_usage` 与累计总量） | **支持**（同目录生成 `rollout-<ts>-<new-uuid>.jsonl`；原地必生 `.bak`） | 支持 | 支持 | 支持 |
| **Kiki** | `~/.kiki/homes/*/sessions/**/agents/*/wire.jsonl` | 完整支持（`loop_event`、`apply_compaction`、`usage.record`） | 完整支持（兼容 camelCase `usage.record` 与 snake_case `StatusUpdate` 及压缩/切模型事件） | **刻意禁用*** | 支持 | 支持 | 支持 |

\* **为什么对 Kiki 刻意禁用写回裁剪？** Kiki 的 `wire.jsonl` 是严格追加式事件溯源（event-sourced）日志，直接覆写或删改历史事件体存在状态重放不一致风险。`ctx-surgeon` 显式声明 `capabilities.forkTrim = false`，绝不假装覆写，而是完整提供只读 X 光诊断、Prompt-Cache 缓存断崖取证、跨 Agent 接力包、匿名 HTML 取证卡与 SHA-256 永久归档快照。

---

## 同类工具定位对比

| 工具 | 核心定位 | 多 Agent（Claude + Codex + Kiki） | Prompt-Cache 缓存断崖取证 | Turn-0 静态税体检 | 单条外科 Fork 裁剪 | 匿名离线 HTML 取证卡 | 运行时依赖 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| **`ctx-surgeon`** | **Context X 光 + 缓存断崖取证 + Turn-0 体检 + 外科 Fork + 接力** | **支持三端** | **支持**（证据驱动归因） | **支持**（全只读零泄密） | **支持**（安全 Fork / `.bak`） | **支持**（离线无脚本） | **0** |
| `ccusage` | 账单与 Token 用量统计 | Claude / Codex 计费 | 不支持 | 不支持 | 不支持 | 不支持 | 多依赖 |
| `claude-code-log` | JSONL 转可读 HTML / Markdown | Claude Code | 不支持 | 不支持 | 不支持 | 原始对话导出 | Python 依赖 |
| `claude-prune` | 按规则批量精简 Claude 会话 | Claude Code | 不支持 | 不支持 | 粗粒度规则清理 | 不支持 | Node 依赖 |

---

## 安全与隐私承诺

完整安全模型见 [SECURITY.md](./SECURITY.md)。核心护栏包括：
- **严格回环与跨站防护**：Web 服务仅绑定 `127.0.0.1`，全部请求校验 `Host` / `Origin` / `Sec-Fetch-Site` 与常量时间比对的每会话随机 `X-Ctx-Surgeon-Token`；会话 API 严格限制在白名单目录内的 `.jsonl` 文件，`GET /api/preflight` 严格限制在启动工作区与预授权目录树内，越界路径一律返回 `403`。
- **Turn-0 体检全只读零泄密**：解析 MCP 配置时仅提取 Server 名称与传输类型，绝不读取或输出 `env`、`headers`、`Authorization`、API Key 或 Token。
- **匿名无脚本 HTML 取证卡**：默认 `--anonymize` 模式绝不导出原始对话正文与代码片段，自动脱敏本机路径/邮箱/凭据，且整份 HTML 零外链、零 `<script>`、全字段严格 HTML 实体转义防 XSS。
- **原子校验写回**：裁剪输出先流式写临时文件并逐行 `JSON.parse` 校验后再原子替换；默认 Fork 模式原文件字节零改动，显式 `--in-place` 必先生成并校验 `.bak` 备份（请勿对正在活跃追加写入的会话执行 `--in-place`）。

---

## 本地开发与测试

```bash
git clone https://github.com/xudukongju/ctx-surgeon.git
cd ctx-surgeon
npm test
node ./bin/ctx-surgeon.mjs ui
```

仅需 Node.js `>=20.0.0`，无需 `npm install`。

## 开源协议

[MIT](./LICENSE)
