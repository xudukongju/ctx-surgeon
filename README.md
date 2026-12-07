# ctx-surgeon

**Local context-rot X-Ray, prompt-cache cliff autopsy, Turn-0 context tax preflight, surgical JSONL trimmer, anonymized HTML autopsy cards, and cross-agent handoff for Claude Code, Codex CLI, and Kiki.**

`127.0.0.1` only · Zero API keys · Zero cloud uploads · Zero runtime npm dependencies · Pure Node.js ≥20 ESM

[![npm version](https://img.shields.io/npm/v/ctx-surgeon.svg)](https://www.npmjs.com/package/ctx-surgeon) [![CI](https://github.com/xudukongju/ctx-surgeon/actions/workflows/ci.yml/badge.svg)](https://github.com/xudukongju/ctx-surgeon/actions/workflows/ci.yml) [![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)

[中文文档](./README.zh-CN.md) · [Security Policy](./SECURITY.md)

![ctx-surgeon local context X-Ray and Prompt-Cache Cliff Autopsy workbench](./docs/preview-light.png)

---

## Why ctx-surgeon?

Long agentic coding sessions get expensive and lose precision well before hitting the nominal context limit. Six failure modes stay hidden in raw JSONL logs and dotfiles:

1. **Prompt-Cache Cliffs** — a 6-minute idle gap, unexpected prefix break, model switch, or compaction boundary silently collapses a 90%+ warm cache to 0% and forces tens of thousands of tokens to be reprocessed uncached.
2. **Turn-0 Static Context Tax** — always-loaded `CLAUDE.md` / `AGENTS.md` rules, global skill manifests, and dozens of MCP server schemas can burn 10%–25% of your context window before Turn 1 even starts.
3. **Giant Tool Outputs** — a single verbose test log, minified bundle stat, or unfiltered command dump eats 10k–40k tokens and stays pinned in every subsequent turn.
4. **Repeated File Reads** — the agent re-reads the exact same file 3–10 times across edits and compactions, paying the same token cost repeatedly.
5. **Compaction & Context Cliffs** — sudden auto-compaction boundaries or single-step spikes silently discard earlier constraints while keeping stale tool noise.
6. **Unshareable Raw Logs** — sharing why a session blew up usually means pasting private code or secrets into an issue or chat.

`ctx-surgeon` gives you **six local-first surgical tools in one zero-dependency CLI & web workbench**:
- **Context X-Ray** — streaming token breakdown and bloat flame bar (tested on 150MB+ logs).
- **Prompt-Cache Cliff Autopsy** — per-turn cache hit-rate timeline + evidence-only root-cause attribution (`COMPACTION_RESET`, `MODEL_SWITCH`, `TTL_GAP_1H`, `TTL_GAP_5M`, `UNEXPLAINED_PREFIX_BREAK`).
- **Turn-0 Static Context Tax Preflight** — read-only, secret-free audit of instructions, skills, and MCP servers before starting a session.
- **Surgical Fork Trimmer** — fold specific giant tool outputs or redundant file reads into 1-line traceable stubs inside a safe forked session.
- **Cross-Agent Handoff Pack** — secret-redacted continuation prompt for Claude Code, Codex CLI, or Markdown.
- **Anonymized Single-File HTML Autopsy Card** — 100% offline, script-free, shareable visual report with inline SVG charts and zero raw conversation prose.

---

## 30-Second Quick Start

Run directly via `npx` with Node.js ≥20 (no build step, zero runtime npm dependencies):

```bash
# 1. Launch the local visual workbench (binds strictly to 127.0.0.1)
npx ctx-surgeon

# Or install globally once to use the short `ctx-surgeon` command:
npm install -g ctx-surgeon

# 2. Scan all local Claude Code, Codex CLI, and Kiki sessions
ctx-surgeon scan --limit 20

# 3. X-Ray a session (token breakdown, bloat targets, and Prompt-Cache Autopsy)
ctx-surgeon inspect ~/.claude/projects/<project>/<session-id>.jsonl

# 4. Run a dedicated Prompt-Cache Cliff Autopsy
ctx-surgeon cache ~/.codex/sessions/2026/.../rollout-*.jsonl

# 5. Audit Turn-0 static context tax in the current workspace (instructions, skills, MCP)
ctx-surgeon preflight .

# 6. Export an anonymized, offline, script-free shareable HTML Autopsy Card
ctx-surgeon report ~/.claude/projects/<project>/<session-id>.jsonl --out autopsy.html

# 7. Safely fork a trimmed copy (original file is never modified)
ctx-surgeon trim ~/.claude/projects/<project>/<session-id>.jsonl --gt 5000 --dedupe-reads --fork

# 8. Export a clean, secret-redacted cross-agent Handoff Pack
ctx-surgeon handoff ~/.codex/sessions/2026/.../rollout-*.jsonl --to claude --out handoff.md
```

No sessions on disk yet? Launch `npx ctx-surgeon` and click **Load Demo** in the top bar to inspect the full X-Ray flame bar, interactive Cache Cliffs SVG timeline, Turn-0 Tax panel, live budget simulator, Handoff drawer, and HTML Card export in 5 seconds.

### Anonymized Shareable HTML Autopsy Card

![ctx-surgeon anonymized single-file HTML autopsy card](./docs/preview-report.png)

---

## Agent Capability Matrix

| Agent | Default Local Paths | X-Ray & Bloat Detection | Prompt-Cache Cliff Autopsy | Write-Back Trim (`--fork` / `--in-place`) | Handoff Pack | HTML Autopsy Card | Archive Snapshot |
| --- | --- | --- | --- | --- | --- | --- | --- |
| **Claude Code** | `~/.claude/projects/**/*.jsonl` | Full | Full (`input_tokens`, `cache_read`, `cache_creation`, streaming dedupe) | **Yes** (safe fork with new UUID + `parentUuid` repair; `.bak` in-place) | Yes | Yes | Yes |
| **Codex CLI** | `~/.codex/sessions/**/*.jsonl`, `~/.codex/archived_sessions/*.jsonl` | Full (streaming, 160MB+ tested) | Full (`token_usage_record` + `last_token_usage`, never cumulative totals) | **Yes** (`rollout-<ts>-<new-uuid>.jsonl` fork; `.bak` in-place) | Yes | Yes | Yes |
| **Kiki** | `~/.kiki/homes/*/sessions/**/agents/*/wire.jsonl` | Full (`loop_event`, `apply_compaction`, `usage.record`) | Full (`usage.record` camelCase & `StatusUpdate` snake_case, compaction/model-switch markers) | **Disabled by design*** | Yes | Yes | Yes |

\* **Why is Write-Back Trim deliberately disabled for Kiki?** Kiki's `wire.jsonl` is an append-only event-sourced journal rather than a mutable message list. `ctx-surgeon` explicitly sets `capabilities.forkTrim = false` and refuses to overwrite append-only event logs, providing full read-only X-Ray diagnostics, Prompt-Cache Cliff Autopsy, Handoff Packs, HTML Autopsy Cards, and SHA-256 archival snapshots instead.

---

## How It Compares

| Tool | Primary Focus | Multi-Agent (Claude + Codex + Kiki) | Prompt-Cache Cliff Autopsy | Turn-0 Preflight (Docs/Skills/MCP) | Surgical Fork Trim | Shareable Anonymized HTML Card | Runtime Deps |
| --- | --- | --- | --- | --- | --- | --- | --- |
| **`ctx-surgeon`** | **Context X-Ray + Cache Autopsy + Preflight + Surgical Fork + Handoff** | **Yes** (3 agents) | **Yes** (evidence-based root causes) | **Yes** (read-only, secret-free) | **Yes** (safe fork + `.bak` in-place) | **Yes** (offline, zero-script) | **0** |
| `ccusage` | Cost & token usage billing tables | Claude / Codex billing | No | No | No | No | Multiple |
| `claude-code-log` | Convert JSONL transcripts to readable HTML/Markdown | Claude Code | No | No | No | Raw transcript export | Python / deps |
| `claude-prune` | Bulk prune/compact Claude JSONL transcripts | Claude Code | No | No | Coarse rule pruning | No | Node deps |

---

## CLI Reference

### `ctx-surgeon [ui]`
Start the local web workbench (strictly `127.0.0.1`, automatic fallback if port `4318` is busy).
```bash
ctx-surgeon ui [--port 4318] [--dir <path>] [--no-open]
```

### `ctx-surgeon scan`
Fast metadata scan across local agent directories (reads only head/tail bytes during discovery).
```bash
ctx-surgeon scan [--agent claude|codex|kiki] [--dir <path>] [--limit 20] [--sort mtime|size] [--json]
```

### `ctx-surgeon inspect <file>`
Stream-parse a session file and output token category breakdown, giant tool outputs, repeated file reads, compaction cliffs, and a Prompt-Cache Autopsy summary (`--json` includes full `cacheAutopsy`).
```bash
ctx-surgeon inspect <file> [--gt 5000] [--json]
```

### `ctx-surgeon cache <file>`
Run a dedicated Prompt-Cache Cliff Autopsy: calculates per-usage-record cache hit rates, overall weighted hit rate, detects genuine warm-prefix collapses (guarding against append-only spikes), attributes each cliff strictly from observable evidence (`COMPACTION_RESET`, `MODEL_SWITCH`, `TTL_GAP_1H`, `TTL_GAP_5M`, `UNEXPLAINED_PREFIX_BREAK`), and estimates extra uncached/reprocessed tokens plus optional USD at public reference list rates (unrecognized/internal models return `null`). `T#` indexes individual usage records (model calls) and `gap` measures wall-clock elapsed time between consecutive usage records (e.g. multiple LLM calls inside a single Kiki turn).
```bash
ctx-surgeon cache <file> [--json]
```

### `ctx-surgeon preflight [dir]`
Strictly read-only audit of static context tax loaded before Turn 1:
- **Instructions**: `CLAUDE.md`, `CLAUDE.local.md`, `.claude/CLAUDE.md`, `.claude/rules/**/*.md`, `AGENTS.md`, `AGENTS.override.md`, `.cursorrules`, `.cursor/rules/*` (plus `~/.claude/*` and `~/.codex/AGENTS.md` unless `--no-home` is passed).
- **Skills**: `.claude/skills/*/SKILL.md` and `.agents/skills/*/SKILL.md` (separating Turn-0 preloaded frontmatter overhead from full on-demand body size).
- **MCP Servers**: `.mcp.json`, `.claude/settings*.json`, `.cursor/mcp.json`, `~/.claude.json`, `~/.codex/config.toml` — extracts only server names and transport types (never reads `env`, `headers`, `Authorization`, or tokens) and estimates ~600 tokens/server heuristic schema overhead.
```bash
ctx-surgeon preflight [dir] [--json] [--no-home]
```

### `ctx-surgeon report <file>`
Generate a single-file, 100% offline, script-free HTML Autopsy Card with inline SVG charts and strict HTML escaping. Defaults to `--anonymize` (strips home/workspace paths, secrets, emails, and exports zero raw conversation prose).
```bash
ctx-surgeon report <file> [--out autopsy.html] [--no-anonymize]
```

### `ctx-surgeon trim <file>`
Headless surgical trimming for Claude Code and Codex CLI sessions. Safe fork is the default; replaced payloads become traceable 1-line stubs (`[ctx-surgeon trimmed: Bash 18450t -> ~25t]`). Do not run `--in-place` on a session file currently being written to by a live agent process.
```bash
ctx-surgeon trim <file> [--gt 5000] [--dedupe-reads] [--ids L5:B0,L8:B0] [--fork | --in-place] [--out <path>] [--dry-run]
```

### `ctx-surgeon handoff <file>`
Distill a clean, structured continuation prompt with noisy tool outputs excluded and secrets automatically redacted.
```bash
ctx-surgeon handoff <file> [--to claude|codex|markdown] [--ids <id1,id2>] [--out <path>]
```

### `ctx-surgeon archive <file>`
Copy a session byte-for-byte into `~/.ctx-surgeon/archives/<agent>/<date>/` (or `--dir`) alongside a `.meta.json` manifest containing its SHA-256 checksum and bloat summary.
```bash
ctx-surgeon archive <file> [--dir <backupDir>]
```

---

## Safety & Privacy Guarantees

See [SECURITY.md](./SECURITY.md) for the complete security model. Key invariants:
- **Loopback & origin isolation**: binds exclusively to `127.0.0.1`, enforces `Host` / `Origin` / `Sec-Fetch-Site` + constant-time `X-Ctx-Surgeon-Token`, and confines both session file APIs and `GET /api/preflight` to pre-authorized canonical roots.
- **Atomic verified writes**: every trimmed JSONL is streamed to a temp file, validated line-by-line with `JSON.parse`, and atomically renamed; `--in-place` creates and verifies a `.bak` copy first.
- **Automatic secret & path redaction**: scrubs API keys (`sk-ant-*`, `sk-*`, `ghp_*`, `AKIA*`, `AIza*`), URL credentials, JWTs, `Bearer` tokens, `Cookie` headers, private keys, emails, and OS home paths.
- **Zero-script offline HTML cards**: zero external requests, zero `<script>` tags, strict entity escaping everywhere.

---

## Development

```bash
git clone https://github.com/xudukongju/ctx-surgeon.git
cd ctx-surgeon
npm test
node ./bin/ctx-surgeon.mjs ui
```

Requires Node.js `>=20.0.0`. No `npm install` step needed.

## License

[MIT](./LICENSE)
