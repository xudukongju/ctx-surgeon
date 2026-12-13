# Changelog

All notable changes to `ctx-surgeon` are documented in this file.

## [0.3.0] - 2026-12-13

### Fixed
- **Streaming usage double-counting eliminated across all adapters**: `claude.mjs`, `codex.mjs`, and `kiki.mjs` now aggregate `reportedUsage` strictly from deduplicated `usageTurns` (`message.id` / `response_id` / `requestId`) instead of accumulating per-chunk streaming updates before deduplication.
- **Dynamic 1M context window detection**: automatically recognizes `1,000,000` token windows for `[1m]` / `1m` / `1000k` model tags or any turn exceeding `200,000` input tokens instead of hardcoding `200,000`.

### Added
- **Subagent Cost & Cache Tree (`src/engine/subagent-tree.mjs`)**:
  - Automatically groups sibling Claude Code subagent logs (`<sessionId>/subagents/agent-*.jsonl`) under their parent session during discovery (with `--include-subagents` opt-in expansion and orphan subagent preservation).
  - Computes **Hidden Subagent Tax %** (both token share and estimated reference USD share) across parent and child nodes.
  - Deterministically detects three subagent cost alerts: `SUBAGENT_MODEL_DRIFT`, `SUBAGENT_FANOUT_SPIKE`, and `SUBAGENT_COLD_CACHE`.
- **Dual-TTL (5m vs 1h) Silent Downgrade Diagnosis & 2026 Pricing (`src/engine/cache.mjs`)**:
  - Parses `usage.cache_creation.ephemeral_5m_input_tokens`, `ephemeral_1h_input_tokens`, `service_tier`, and `speed`.
  - Adds `TTL_SILENT_DOWNGRADE_1H_TO_5M` root-cause attribution when a warm 1h ephemeral cache silently reverts to 5m writes across a `5m..60m` idle gap, plus 1h write premium and downgrade waste estimation.
  - Updates reference pricing for 2026 models (`claude-opus-4-7`, `claude-opus-4-5/4-6`, `claude-sonnet-4-6`, `claude-haiku-4-5`, `gpt-5.x`, `o4-mini`) with separate 5m (1.25x) and 1h (2.0x) cache write rates while returning `null` for unknown/internal models.
- **GitHub Issue Markdown Report (`src/engine/markdown-report.mjs`) & HTML 0.3.0 Upgrade**:
  - Added `ctx-surgeon report <file|--demo> --format md|html` with Unicode cache hit-rate sparklines, Dual-TTL summary, Subagent Cost & Cache Tree, and strict default anonymization (zero prose, zero home paths, zero secrets, zero `<script>` tags, zero external URLs).
  - Upgraded the offline HTML Autopsy Card with Dual-TTL breakdown bars and the Subagent Cost & Cache Tree section.
- **Multi-Session Fleet Summary (`src/engine/fleet.mjs`)**:
  - Added `ctx-surgeon summary [--days 7|30] [--agent all|claude|codex|kiki] [--json | --md]` and `GET /api/summary` for read-only cross-agent fleet audits.
  - Added `--demo` support to `ui`, `inspect`, `cache`, and `report`, plus `--tree` to `inspect`.
- **Web X-Ray Workbench Upgrades**:
  - Added the interactive **Subagents** tab with Hidden Subagent Tax bar, alert badges, and expandable child node rows.
  - Added the Dual-TTL summary strip inside **Cache Cliffs** and a one-click **Copy Issue Markdown** button in the action console.

## [0.2.0] - 2026-04-17

### Added
- Prompt-Cache Cliff Autopsy (`ctx-surgeon cache`, SVG hit-rate timeline, evidence-only root-cause attribution).
- Turn-0 Static Context Tax Preflight (`ctx-surgeon preflight`, read-only secret-free audit of instructions, skills, and MCP servers).
- Offline, script-free, anonymized single-file HTML Autopsy Card (`ctx-surgeon report`).

## [0.1.0] - 2026-04-12

### Added
- Initial release with local Context X-Ray, Claude Code / Codex CLI / Kiki adapters, safe fork surgical trimming, cross-agent Handoff Pack export, and `127.0.0.1` web workbench.
