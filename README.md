# ctx-surgeon

**Local context-rot X-Ray, surgical JSONL session trimmer, and cross-agent handoff workbench for Claude Code, Codex CLI, and Kiki.**

`127.0.0.1` only · Zero API keys · Zero cloud uploads · Zero runtime npm dependencies · Pure Node.js ≥20 ESM

[![npm version](https://img.shields.io/npm/v/ctx-surgeon.svg)](https://www.npmjs.com/package/ctx-surgeon) [![CI](https://github.com/xudukongju/ctx-surgeon/actions/workflows/ci.yml/badge.svg)](https://github.com/xudukongju/ctx-surgeon/actions/workflows/ci.yml) [![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)

[中文文档](./README.zh-CN.md)

![ctx-surgeon local context X-Ray workbench](./docs/preview-light.png)

---

## Why ctx-surgeon?

Long agentic coding sessions degrade well before hitting the nominal context window limit. Most of the waste is invisible from the terminal:

1. **Giant Tool Outputs** — a single verbose test log, minified bundle stat, or unfiltered command dump eats 10k–40k tokens and stays pinned in every subsequent turn.
2. **Repeated File Reads** — the agent re-reads the exact same file 3–10 times across edits and compactions, paying the same token cost repeatedly.
3. **Compaction & Context Cliffs** — sudden auto-compaction boundaries or single-step spikes silently discard earlier constraints while keeping stale tool noise.

`ctx-surgeon` lets you **X-Ray any local session JSONL**, **surgically fold specific bloated tool outputs into 1-line traceable stubs inside a safe forked copy**, or **distill a secret-redacted Handoff Pack** to continue cleanly in another session or agent.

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

# 3. X-Ray a specific session in your terminal
ctx-surgeon inspect ~/.claude/projects/<project>/<session-id>.jsonl

# 4. Safely fork a trimmed copy (original file is never modified)
ctx-surgeon trim ~/.claude/projects/<project>/<session-id>.jsonl --gt 5000 --dedupe-reads --fork

# 5. Export a clean, secret-redacted cross-agent Handoff Pack
ctx-surgeon handoff ~/.codex/sessions/2026/.../rollout-*.jsonl --to claude --out handoff.md

# 6. Save a permanent SHA-256 checksummed snapshot (protects against auto-cleanup)
ctx-surgeon archive ~/.claude/projects/<project>/<session-id>.jsonl
```

No sessions on disk yet? Launch `npx ctx-surgeon` and click **Load Demo** in the top bar to test the full X-Ray, flame bar, live budget simulator, and Handoff drawer in 5 seconds.

---

## How It Compares

| Tool | Primary Focus | Multi-Agent (Claude + Codex + Kiki) | Surgical Single-Item Trim & Fork | Repeated File-Read Detector | Cross-Agent Handoff Pack | Runtime Deps |
| --- | --- | --- | --- | --- | --- | --- |
| **`ctx-surgeon`** | **Context X-Ray + Surgical Fork Trim + Cross-Agent Handoff** | **Yes** (3 agents) | **Yes** (safe fork + `.bak` in-place) | **Yes** (keeps latest read) | **Yes** (`claude` / `codex` / `markdown` + redaction) | **0** |
| `ccusage` | Cost & token usage billing tables | Claude / Codex billing | No (read-only analytics) | No | No | Multiple |
| `claude-code-log` | Convert JSONL transcripts to readable HTML/Markdown | Claude Code | No (read-only viewer) | No | No | Python / deps |
| `claude-prune` | Bulk prune/compact Claude JSONL transcripts | Claude Code | Coarse rule pruning | No | No | Node deps |

---

## Supported Agents & Capabilities

| Agent | Default Local Paths | X-Ray & Bloat Detection | Safe Fork Trim | In-Place Trim (`.bak`) | Handoff Pack | Archive Snapshot |
| --- | --- | --- | --- | --- | --- | --- |
| **Claude Code** | `~/.claude/projects/**/*.jsonl` | Full | Yes (new UUID `sessionId`, repairs `parentUuid` chain) | Yes | Yes | Yes |
| **Codex CLI** | `~/.codex/sessions/**/*.jsonl`, `~/.codex/archived_sessions/*.jsonl` | Full (streaming, tested on 160MB+ files) | Yes (`rollout-<ts>-<new-uuid>.jsonl`) | Yes | Yes | Yes |
| **Kiki** | `~/.kiki/homes/*/sessions/**/agents/main/wire.jsonl` | Full (`loop_event`, `apply_compaction`, `usage.record`) | Disabled by design* | Disabled by design* | Yes | Yes |

\* **Why is Fork Trim disabled for Kiki?** Kiki's `wire.jsonl` is an append-only event-sourced journal rather than a flat message list. `ctx-surgeon` refuses to pretend-overwrite event-sourced logs (`capabilities.forkTrim = false`) and instead focuses on X-Ray diagnostics, Handoff Pack export, and permanent archival snapshots.

---

## CLI Reference

### `ctx-surgeon [ui]`
Start the local web workbench.

```bash
ctx-surgeon ui [--port 4318] [--dir <path>] [--no-open]
```
- Strictly binds to `127.0.0.1` (never `0.0.0.0`).
- Automatically falls back to a free loopback port if `4318` is already in use.

### `ctx-surgeon scan`
Fast metadata scan across local agent directories (reads only head/tail bytes during discovery so hundreds of large files list in milliseconds).

```bash
ctx-surgeon scan [--agent claude|codex|kiki] [--dir <path>] [--limit 20] [--sort mtime|size] [--json]
```

### `ctx-surgeon inspect <file>`
Stream-parse a session file and output token category breakdown plus the 3 bloat detectors (Giant Tool Outputs, Repeated File Reads, Compaction & Context Cliffs).

```bash
ctx-surgeon inspect <file> [--gt 5000] [--json]
```

### `ctx-surgeon trim <file>`
Headless surgical trimming for Claude Code and Codex CLI sessions.

```bash
ctx-surgeon trim <file> [--gt 5000] [--dedupe-reads] [--ids L5:B0,L8:B0] [--fork | --in-place] [--out <path>] [--dry-run]
```
- **Safe Fork is the default**: writes a new session file with a fresh UUID and leaves the original file byte-for-byte untouched.
- Replaced payloads become traceable 1-line stubs:
  `[ctx-surgeon trimmed: Bash 18450t -> ~25t]`
- `--in-place` always creates and byte-verifies a `.bak` copy before atomically replacing the target. Do not run `--in-place` on a session file that is actively being appended to by a running agent process (use the default `--fork` mode instead).

### `ctx-surgeon handoff <file>`
Distill a clean, structured continuation prompt (`Goal`, `Workspace & Modified Files`, `Key Decisions & Constraints`, `Open Issues`, `Selected High-Signal Context`) with noisy tool outputs excluded and high-risk secrets automatically redacted.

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

- **Loopback & origin isolation**: HTTP server binds exclusively to `127.0.0.1`, enforces strict `Host` / `Origin` / `Sec-Fetch-Site` checks, requires a per-session `X-Ctx-Surgeon-Token` CSRF header on every `/api/*` request, and confines HTTP file access strictly to allowed `.jsonl` session roots (no client-chosen `dir`, `outPath`, `inPlace`, or `archiveDir` over HTTP). No outbound network calls, no analytics, no telemetry.
- **Atomic verified writes**: Every trimmed JSONL file is streamed to a temporary file, validated line-by-line with `JSON.parse`, and only then atomically renamed. Avoid `--in-place` on sessions currently being written to by a live agent process; the default safe fork mode never touches the original file.
- **Chain integrity**: Claude Code forks assign a new `sessionId` and preserve/repair `parentUuid` links across the entire stream.
- **Automatic secret redaction**: Handoff Packs and diagnostic previews automatically redact API keys (`sk-ant-*`, `sk-*`, `ghp_*`, `AKIA*`, `AIza*`), JWTs, `Bearer` tokens, `Cookie` headers, private keys, and auth env pairs.
- **Streaming memory profile**: Built on `fs.createReadStream` + `readline` so 150MB+ Codex rollout logs parse in sub-second time without OOM.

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
