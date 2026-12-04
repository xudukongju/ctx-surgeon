# ctx-surgeon

**面向 Claude Code、Codex CLI 与 Kiki 的本地 Context 腐烂 X 光诊断台、外科手术单条裁剪器与跨 Agent 无损接力工具。**

100% 本地运行（仅监听 `127.0.0.1`）· 零 API Key · 零云端上传 · 零运行时 npm 依赖 · 纯 Node.js ≥20 ESM

[![npm version](https://img.shields.io/npm/v/ctx-surgeon.svg)](https://www.npmjs.com/package/ctx-surgeon) [![CI](https://github.com/xudukongju/ctx-surgeon/actions/workflows/ci.yml/badge.svg)](https://github.com/xudukongju/ctx-surgeon/actions/workflows/ci.yml) [![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)

[English README](./README.md)

![ctx-surgeon 本地 Context X 光手术台预览](./docs/preview-light.png)

---

## 为什么需要 ctx-surgeon？

长时间的 Coding Agent 会话往往在真正撞上上下文上限之前就已经明显变笨、忘约束、重复犯错。绝大多数浪费藏在终端看不见的 JSONL 历史里：

1. **巨型工具输出（Giant Tool Outputs）**：一条未截断的测试全量日志、打包 stats JSON 或命令输出动辄吃掉 10k–40k tokens，并在后续每一轮持续占位。
2. **重复文件读取（Repeated File Reads）**：同一个源码文件在多次修改与压缩之间被反复 `Read`/`cat` 3～10 次，旧副本白白消耗预算。
3. **压缩断崖与尖刺（Compaction / Context Cliffs）**：自动压缩边界或单步 Token 激增让早期关键约束被挤掉，却留下了大段低价值噪声。

`ctx-surgeon` 让你能够**像拍 X 光片一样透视本地会话日志**，**按条勾选毒瘤安全 Fork 一份干净新会话（原文件零改动）**，或**一键导出自动脱敏的跨 Agent 接力包（Handoff Pack）**，在新会话或其他 Agent 中丝滑续跑。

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

# 3. 终端彩色 X 光拆解单个会话与 Top 毒瘤
ctx-surgeon inspect ~/.claude/projects/<project>/<session-id>.jsonl

# 4. 安全 Fork 裁剪一份干净会话（默认绝不改动原文件）
ctx-surgeon trim ~/.claude/projects/<project>/<session-id>.jsonl --gt 5000 --dedupe-reads --fork

# 5. 导出自动脱敏的跨 Agent 接力包（支持 claude / codex / markdown）
ctx-surgeon handoff ~/.codex/sessions/2026/.../rollout-*.jsonl --to claude --out handoff.md

# 6. 一键保存带 SHA-256 校验的本地永久归档快照（防默认自动清理）
ctx-surgeon archive ~/.claude/projects/<project>/<session-id>.jsonl
```

本机暂时没有会话日志？运行 `npx ctx-surgeon` 后点击顶栏 **Load Demo**，5 秒即可体验完整的火焰条、毒瘤勾选、实时预算对比与接力包预览。

---

## 同类工具定位对比

| 工具 | 核心定位 | 多 Agent（Claude + Codex + Kiki） | 单条外科裁剪与安全 Fork | 重复读文件检测 | 跨 Agent 接力包 | 运行时依赖 |
| --- | --- | --- | --- | --- | --- | --- |
| **`ctx-surgeon`** | **Context X 光诊断 + 单条外科 Fork 裁剪 + 跨 Agent 接力** | **支持三端** | **支持**（默认安全 Fork / 原地必生 `.bak`） | **支持**（保留最新一次） | **支持**（3 种目标格式 + 自动脱敏） | **0** |
| `ccusage` | 账单与 Token 用量统计 | Claude / Codex 计费 | 不支持（只读统计） | 不支持 | 不支持 | 多依赖 |
| `claude-code-log` | JSONL 转可读 HTML / Markdown | Claude Code | 不支持（只读浏览） | 不支持 | 不支持 | Python 依赖 |
| `claude-prune` | 按规则批量精简 Claude 会话 | Claude Code | 粗粒度规则清理 | 不支持 | 不支持 | Node 依赖 |

---

## 三端适配与能力边界

| Agent | 默认扫描路径 | X 光诊断与 3 类毒瘤检测 | 安全 Fork 裁剪 | 原地裁剪（必生 `.bak`） | 跨 Agent 接力包 | 永久归档快照 |
| --- | --- | --- | --- | --- | --- | --- |
| **Claude Code** | `~/.claude/projects/**/*.jsonl` | 完整支持 | 支持（生成新 UUID `sessionId`，修补 `parentUuid` 链） | 支持 | 支持 | 支持 |
| **Codex CLI** | `~/.codex/sessions/**/*.jsonl`, `~/.codex/archived_sessions/*.jsonl` | 完整支持（流式解析，实测 160MB+ 秒开不 OOM） | 支持（同目录生成 `rollout-<ts>-<new-uuid>.jsonl`） | 支持 | 支持 | 支持 |
| **Kiki** | `~/.kiki/homes/*/sessions/**/agents/main/wire.jsonl` | 完整支持（`loop_event`、`apply_compaction`、`usage.record`） | 明确关闭* | 明确关闭* | 支持 | 支持 |

\* **为什么对 Kiki 明确关闭覆写/Fork 裁剪？** Kiki 的 `wire.jsonl` 是严格事件溯源（event-sourced）追加日志，直接篡改事件体存在状态重放不一致风险。`ctx-surgeon` 显式声明 `capabilities.forkTrim = false`，绝不在界面或 CLI 里假装覆写，而是聚焦 X 光诊断、毒瘤定位、跨 Agent 接力包导出与永久快照归档。

---

## 安全与隐私承诺

- **严格回环与跨站防护**：Web 服务只绑定 `127.0.0.1`，对全部请求校验 `Host` / `Origin` / `Sec-Fetch-Site`，全部 `/api/*` 请求强制携带每会话随机 `X-Ctx-Surgeon-Token` 并限制只读/只 Fork 白名单目录内的 `.jsonl` 会话文件（HTTP 端禁用客户端传入 `dir`、`outPath`、`inPlace`、`archiveDir`）；零外网请求、零埋点、零遥测。
- **原子校验写回**：裁剪输出先流式写入临时文件，逐行 `JSON.parse` 校验通过后再原子替换；默认 Fork 模式原文件字节零改动，显式 `--in-place` 模式强制先创建并校验 `.bak` 备份。请勿对当前仍在活跃追加写入的会话执行 `--in-place`（默认安全 Fork 模式不受影响）。
- **单行可追踪折叠**：被裁剪的冗长工具输出折叠为清晰的 `[ctx-surgeon trimmed: <tool> <origTokens>t -> ~25t]` 标记，便于后续人工或模型追溯。
- **高风险凭据自动脱敏**：导出接力包与诊断预览时自动脱敏常见 API Key（`sk-ant-*`、`sk-*`、`ghp_*`、`AKIA*`、`AIza*`）、JWT、`Bearer` Token、`Cookie` 与私钥块。
- **大文件流式零 OOM**：列表阶段只读文件头尾字节提取元数据；深度 X 光与裁剪写回全程 `fs.createReadStream` + `readline` 流式处理，160MB+ 真实 Codex 日志可在 1 秒内完成解析。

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
