# Security Policy

## Supported Versions

Security fixes are maintained on the latest `0.2.x` release line of `ctx-surgeon`.

| Version | Supported |
| --- | --- |
| `0.2.x` | Yes |
| `< 0.2.0` | Upgrade to `0.2.x` |

## Security Model & Local-Only Architecture

`ctx-surgeon` runs 100% locally with zero runtime npm dependencies and makes zero outbound network requests.

### 1. Loopback HTTP Server Hardening
- **Loopback bind only**: `ctx-surgeon ui` binds strictly to `127.0.0.1` (never `0.0.0.0`).
- **DNS rebinding & cross-site defense**: Every request is validated against the bound loopback `Host` header, loopback `Origin` header (when present), and `Sec-Fetch-Site !== cross-site`.
- **Per-session CSRF token**: Every `/api/*` request requires a constant-time-verified `X-Ctx-Surgeon-Token` injected only into `index.html` with `Cache-Control: no-store`. State-changing `POST` endpoints also enforce `Content-Type: application/json`.
- **Strict filesystem allowlists**:
  - Session endpoints (`/api/analyze`, `/api/preview-trim`, `/api/fork`, `/api/handoff`, `/api/report`, `/api/archive`) only access regular `.jsonl` files inside the server's pre-configured agent roots after `fs.realpathSync` symlink resolution, returning `403` before exposing file existence outside allowed roots.
  - Client-supplied `dir` on `/api/sessions`, `outPath`, `inPlace`, and `archiveDir` are disabled over HTTP.
  - `GET /api/preflight` is strictly confined to the server's authorized workspace root (and pre-configured `--dir` roots) after canonical symlink resolution; arbitrary directory traversal or external paths return `403`.

### 2. Read-Only Preflight & Zero Credential Leakage
- `ctx-surgeon preflight` is strictly read-only and never modifies repository or home config files.
- When parsing MCP configurations (`.mcp.json`, `.claude/settings*.json`, `~/.claude.json`, `~/.codex/config.toml`, `.cursor/mcp.json`), only server names and transport types are extracted; `env`, `headers`, `Authorization`, `bearer_token`, `args`, and raw credential values are ignored and never emitted.

### 3. Anonymized, Script-Free HTML Autopsy Cards
- `ctx-surgeon report` defaults to `--anonymize` (`anonymize: true`): raw conversation prose, user prompts, and code snippets are never exported, and paths/credentials/emails/high-entropy tokens are scrubbed.
- Generated single-file HTML cards load zero external assets (no CDNs, fonts, images, or remote CSS), contain zero `<script>` tags, and apply strict HTML entity escaping to every interpolated field to prevent stored XSS.

### 4. Safe Write-Back & Append-Only Protection
- Surgical trimming defaults to safe fork mode (writing a new session file with a fresh UUID and never modifying the source log).
- Explicit CLI `--in-place` writes a byte-verified `.bak` backup first, validates every rewritten JSONL line with `JSON.parse`, and renames atomically.
- Kiki `wire.jsonl` logs are append-only event journals; write-back trimming is deliberately disabled (`capabilities.forkTrim = false`).

## Reporting a Vulnerability

If you discover a security issue in `ctx-surgeon` (such as a path traversal bypass, CSRF/origin validation flaw, credential leak in reports/handoffs/preflight, or XSS in generated HTML):

1. Please open a private GitHub Security Advisory at [github.com/xudukongju/ctx-surgeon/security/advisories/new](https://github.com/xudukongju/ctx-surgeon/security/advisories/new) (preferred), or report minimal reproduction details via the repository issue tracker if non-sensitive.
2. Include the affected command or API endpoint, Node.js version, OS, and a minimal synthetic proof of concept (never attach real API keys or private session logs).
3. We aim to acknowledge reports within 72 hours and publish a patched release promptly after verification.
