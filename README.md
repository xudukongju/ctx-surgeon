# ctx-surgeon

**Local context-rot X-Ray, Dual-TTL prompt-cache cliff autopsy, subagent cost tree, multi-session fleet audit, Turn-0 preflight, surgical JSONL trimmer, and anonymized HTML/Markdown reports for Claude Code, Codex CLI, and Kiki.**

`127.0.0.1` only · Zero API keys · Zero cloud uploads · Zero runtime npm dependencies · Pure Node.js ≥20 ESM

[![npm version](https://img.shields.io/npm/v/ctx-surgeon.svg)](https://www.npmjs.com/package/ctx-surgeon) [![CI](https://github.com/xudukongju/ctx-surgeon/actions/workflows/ci.yml/badge.svg)](https://github.com/xudukongju/ctx-surgeon/actions/workflows/ci.yml) [![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)

[中文文档](./README.zh-CN.md) · [Changelog](./CHANGELOG.md) · [Security Policy](./SECURITY.md)

![ctx-surgeon local context X-Ray and Prompt-Cache Cliff Autopsy workbench](./docs/preview-light.png)

---

## Why ctx-surgeon?

Long agentic coding sessions get expensive and lose precision well before hitting the nominal context limit. Seven failure modes stay hidden inside raw JSONL logs and dotfiles:

1. **Prompt-Cache Cliffs & Silent 1h → 5m TTL Downgrades** — a 6-minute idle gap, a silent downgrade from 1h ephemeral cache back to 5m writes, an unexpected prefix break, a model switch, or a compaction boundary collapses a 90%+ warm cache to 0% and forces tens of thousands of tokens to be reprocessed uncached.
2. **Hidden Subagent Tax** — spawned Claude Code subagents under `<sessionId>/subagents/agent-*.jsonl` quietly burn 30%–60% of total session cost via model drift (e.g., Sonnet parent spawning Opus child), fanout spikes, or cold caches (<25% hit rate).
3. **Turn-0 Static Context Tax** — always-loaded `CLAUDE.md` / `AGENTS.md` rules, global skill manifests, and dozens of MCP server schemas can burn 10%–25% of your context window before Turn 1 even starts.
4. **Giant Tool Outputs** — a single verbose test log, minified bundle stat, or unfiltered command dump eats 10k–40k tokens and stays pinned in every subsequent turn.
5. **Repeated File Reads** — the agent re-reads the exact same file 3–10 times across edits and compactions, paying the same token cost repeatedly.
6. **Compaction & Context Cliffs** — sudden auto-compaction boundaries or single-step spikes silently discard earlier constraints while keeping stale tool noise.
7. **Unshareable Raw Logs** — filing a GitHub issue or sharing why a session blew up usually means risking private code, home paths, or secrets.

`ctx-surgeon` bundles **eight local-first surgical tools in one zero-dependency CLI & web workbench**:
- **Context X-Ray** — streaming token breakdown, bloat flame bar, and dynamic `200k` / `1M` context window detection (tested on 150MB+ logs, with deduplicated streaming usage accounting).
- **Dual-TTL Prompt-Cache Cliff Autopsy** — per-turn cache hit-rate timeline, 5m vs 1h ephemeral cache write accounting, 2026 reference pricing, and evidence-only root-cause attribution (`COMPACTION_RESET`, `MODEL_SWITCH`, `TTL_SILENT_DOWNGRADE_1H_TO_5M`, `TTL_GAP_1H`, `TTL_GAP_5M`, `UNEXPLAINED_PREFIX_BREAK`).
- **Subagent Cost & Cache Tree** — automatic sibling subagent grouping, Hidden Subagent Tax % (tokens & est. USD), and deterministic alerts (`SUBAGENT_MODEL_DRIFT`, `SUBAGENT_FANOUT_SPIKE`, `SUBAGENT_COLD_CACHE`).
- **Multi-Session Fleet Summary** — read-only 7-day / 30-day audit across all local Claude Code, Codex CLI, and Kiki sessions.
- **Turn-0 Static Context Tax Preflight** — read-only, secret-free audit of instructions, skills, and MCP servers before starting a session.
- **Surgical Fork Trimmer** — fold specific giant tool outputs or redundant file reads into 1-line traceable stubs inside a safe forked session with repaired `parentUuid` chains.
- **Cross-Agent Handoff Pack** — secret-redacted continuation prompt for Claude Code, Codex CLI, or Markdown.
- **Anonymized HTML Card & GitHub Issue Markdown** — 100% offline, script-free HTML cards and copy-paste-ready Markdown reports with Unicode sparklines and zero raw conversation prose.

---

## 30-Second Quick Start

Run directly via `npx` with Node.js ≥20 (no build step, zero runtime npm dependencies):

```bash
# 1. Launch the local visual workbench (strictly 127.0.0.1; add --demo for instant walkthrough)
npx ctx-surgeon
npx ctx-surgeon --demo

# Or install globally once to use the short `ctx-surgeon` command:
npm install -g ctx-surgeon

# 2. Scan all local Claude Code, Codex CLI, and Kiki sessions (groups sibling subagents by default)
ctx-surgeon scan --limit 20

# 3. X-Ray a session with its Subagent Cost & Cache Tree
ctx-surgeon inspect ~/.claude/projects/<project>/<session-id>.jsonl --tree
ctx-surgeon inspect --demo --tree

# 4. Run a dedicated Dual-TTL Prompt-Cache Cliff Autopsy
ctx-surgeon cache ~/.codex/sessions/2026/.../rollout-*.jsonl

# 5. Audit all local sessions over the past 7 or 30 days (read-only fleet digest)
ctx-surgeon summary --days 7
ctx-surgeon summary --days 30 --md

# 6. Audit Turn-0 static context tax in the current workspace (instructions, skills, MCP)
ctx-surgeon preflight .

# 7. Export an anonymized HTML Autopsy Card or GitHub-Issue-ready Markdown report
ctx-surgeon report ~/.claude/projects/<project>/<session-id>.jsonl --out autopsy.html
ctx-surgeon report --demo --format md

# 8. Safely fork a trimmed copy (original file is never modified)
ctx-surgeon trim ~/.claude/projects/<project>/<session-id>.jsonl --gt 5000 --dedupe-reads --fork

# 9. Export a clean, secret-redacted cross-agent Handoff Pack
ctx-surgeon handoff ~/.codex/sessions/2026/.../rollout-*.jsonl --to claude --out handoff.md
```

No sessions on disk yet? Launch `npx ctx-surgeon --demo` (or click **Load Demo** in the top bar) to inspect the full X-Ray flame bar, interactive Dual-TTL Cache Cliffs SVG timeline, Subagents Tree tab, Turn-0 Tax panel, live budget simulator, Handoff drawer, HTML Card export, and one-click **Copy Issue Markdown** in 5 seconds.

### Anonymized Shareable HTML Autopsy Card

![ctx-surgeon anonymized single-file HTML autopsy card](./docs/preview-report.png)

---

## Agent Capability Matrix

| Agent | Default Local Paths | X-Ray & Bloat Detection | Dual-TTL Prompt-Cache Autopsy | Subagent Tree | Write-Back Trim (`--fork` / `--in-place`) | Handoff / HTML / Issue MD | Archive Snapshot |
| --- | --- | --- | --- | --- | --- | --- | --- |
| **Claude Code** | `~/.claude/projects/**/*.jsonl` | Full (`200k` & `1M` dynamic window) | Full (`input_tokens`, `cache_read`, `cache_creation` 5m/1h split, streaming dedupe) | **Full** (`<sessionId>/subagents/*.jsonl` grouping + 3 alerts) | **Yes** (safe fork with new UUID + `parentUuid` repair; `.bak` in-place) | Yes | Yes |
| **Codex CLI** | `~/.codex/sessions/**/*.jsonl`, `~/.codex/archived_sessions/*.jsonl` | Full (streaming, 160MB+ tested) | Full (`token_usage_record` + `last_token_usage`, deduped per-call usage) | Single-session | **Yes** (`rollout-<ts>-<new-uuid>.jsonl` fork; `.bak` in-place) | Yes | Yes |
| **Kiki** | `~/.kiki/homes/*/sessions/**/agents/*/wire.jsonl` | Full (`loop_event`, `apply_compaction`, `usage.record`) | Full (`usage.record` camelCase & `StatusUpdate` snake_case, deduped, compaction/model-switch markers) | Single-session | **Disabled by design*** | Yes | Yes |

\* **Why is Write-Back Trim deliberately disabled for Kiki?** Kiki's `wire.jsonl` is an append-only event-sourced journal rather than a mutable message list. `ctx-surgeon` explicitly sets `capabilities.forkTrim = false` and refuses to overwrite append-only event logs, providing full read-only X-Ray diagnostics, Prompt-Cache Cliff Autopsy, Handoff Packs, HTML/Markdown Autopsy Reports, Fleet Summaries, and SHA-256 archival snapshots instead.

---

## How It Compares

| Tool | Primary Focus | Multi-Agent (Claude + Codex + Kiki) | Dual-TTL Cache Cliff Autopsy | Subagent Tree & Hidden Tax | Turn-0 Preflight | Surgical Fork Trim | Shareable HTML & Issue MD | Runtime Deps |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| **`ctx-surgeon`** | **Context X-Ray + Dual-TTL Autopsy + Subagent Tree + Fleet Audit + Surgical Fork** | **Yes** (3 agents) | **Yes** (incl. 1h→5m downgrade) | **Yes** (3 alerts) | **Yes** (read-only) | **Yes** (safe fork + `.bak`) | **Yes** (anonymized, offline) | **0** |
| `ccusage` | Cost & token usage billing tables | Claude / Codex billing | No | No | No | No | No | Multiple |
| `claude-code-log` | Convert JSONL transcripts to readable HTML/Markdown | Claude Code | No | No | No | No | Raw transcript export | Python / deps |
| `claude-prune` | Bulk prune/compact Claude JSONL transcripts | Claude Code | No | No | No | Coarse rule pruning | No | Node deps |

---

## CLI Reference

### `ctx-surgeon [ui]`
Start the local web workbench (strictly `127.0.0.1`, automatic fallback if port `4318` is busy).
```bash
ctx-surgeon ui [--port 4318] [--dir <path>] [--demo] [--no-open]
```

### `ctx-surgeon scan`
Fast metadata scan across local agent directories (reads only head/tail bytes during discovery). Groups sibling subagent files under their parent session by default; pass `--include-subagents` to list them flat.
```bash
ctx-surgeon scan [--agent claude|codex|kiki] [--dir <path>] [--limit 20] [--sort mtime|size] [--include-subagents] [--json]
```

### `ctx-surgeon inspect <file | --demo>`
Stream-parse a session file and output token category breakdown, giant tool outputs, repeated file reads, compaction cliffs, Prompt-Cache Autopsy (with Dual-TTL summary), and Subagent Cost & Cache Tree (`--tree`; `--json` includes full `cacheAutopsy` and `subagentTree`).
```bash
ctx-surgeon inspect <file | --demo> [--gt 5000] [--tree] [--json]
```

### `ctx-surgeon cache <file | --demo>`
Run a dedicated Dual-TTL Prompt-Cache Cliff Autopsy: calculates per-usage-record cache hit rates, 5m vs 1h ephemeral write volumes and premiums, detects genuine warm-prefix collapses (guarding against append-only spikes), attributes each cliff strictly from observable evidence (`COMPACTION_RESET`, `MODEL_SWITCH`, `TTL_SILENT_DOWNGRADE_1H_TO_5M`, `TTL_GAP_1H`, `TTL_GAP_5M`, `UNEXPLAINED_PREFIX_BREAK`), and estimates extra uncached/reprocessed tokens plus optional USD at public 2026 reference list rates (unrecognized/internal models return `null`).
```bash
ctx-surgeon cache <file | --demo> [--json]
```

### `ctx-surgeon summary`
Read-only multi-session fleet audit over the past `N` days across local Claude Code, Codex CLI, and Kiki sessions. Aggregates weighted cache hit rate, cache cliffs by cause, Dual-TTL 1h→5m silent downgrades, Hidden Subagent Tax %, and top problem sessions.
```bash
ctx-surgeon summary [--days 7|30] [--agent all|claude|codex|kiki] [--dir <path>] [--limit 200] [--json | --md]
```

### `ctx-surgeon preflight [dir]`
Strictly read-only audit of static context tax loaded before Turn 1:
- **Instructions**: `CLAUDE.md`, `CLAUDE.local.md`, `.claude/CLAUDE.md`, `.claude/rules/**/*.md`, `AGENTS.md`, `AGENTS.override.md`, `.cursorrules`, `.cursor/rules/*` (plus `~/.claude/*` and `~/.codex/AGENTS.md` unless `--no-home` is passed).
- **Skills**: `.claude/skills/*/SKILL.md` and `.agents/skills/*/SKILL.md` (separating Turn-0 preloaded frontmatter overhead from full on-demand body size).
- **MCP Servers**: `.mcp.json`, `.claude/settings*.json`, `.cursor/mcp.json`, `~/.claude.json`, `~/.codex/config.toml` — extracts only server names and transport types (never reads `env`, `headers`, `Authorization`, or tokens) and estimates ~600 tokens/server heuristic schema overhead.
```bash
ctx-surgeon preflight [dir] [--json] [--no-home]
```

### `ctx-surgeon report <file | --demo>`
Generate a single-file, 100% offline, script-free HTML Autopsy Card (`--format html`, default) or a GitHub-Issue-ready Markdown report with Unicode sparkline (`--format md`). Defaults to anonymized export (strips home/workspace paths, secrets, emails, and exports zero raw conversation prose). Omit `--out` to stream directly to stdout.
```bash
ctx-surgeon report <file | --demo> [--format html|md] [--out autopsy.html] [--no-anonymize]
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
- **Loopback & origin isolation**: binds exclusively to `127.0.0.1`, enforces `Host` / `Origin` / `Sec-Fetch-Site` + constant-time `X-Ctx-Surgeon-Token`, blocks client-controlled `dir` / `outPath` / `inPlace` / `archiveDir` over HTTP (including `/api/sessions` and `/api/summary`), and confines file and preflight APIs to pre-authorized canonical roots.
- **Atomic verified writes**: every trimmed JSONL is streamed to a temp file, validated line-by-line with `JSON.parse`, and atomically renamed; `--in-place` creates and verifies a `.bak` copy first.
- **Automatic secret & path redaction**: scrubs API keys (`sk-ant-*`, `sk-*`, `ghp_*`, `AKIA*`, `AIza*`), URL credentials, JWTs, `Bearer` tokens, `Cookie` headers, private keys, emails, and OS home paths.
- **Zero-script offline reports**: both HTML Autopsy Cards and GitHub Issue Markdown exports contain zero external resource requests, zero `<script>` tags, zero raw conversation prose, and strict entity escaping everywhere.

---

## Development

```bash
git clone https://github.com/xudukongju/ctx-surgeon.git
cd ctx-surgeon
npm test
node ./bin/ctx-surgeon.mjs ui --demo
```

Requires Node.js `>=20.0.0`. No `npm install` step needed.

## License

[MIT](./LICENSE)
