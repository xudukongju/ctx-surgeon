/**
 * Turn-0 Static Context Tax Preflight Scanner.
 *
 * Strictly read-only, zero-secret-leak inspection of static instructions,
 * skill manifests, and MCP server configurations that consume prompt context
 * before Turn 1 even begins.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { estimateTokens } from '../utils/tokens.mjs';
import { redactSecrets } from '../utils/redact.mjs';

export const MCP_TOKENS_PER_SERVER_HEURISTIC = 600;
export const SKILL_ENTRY_WRAPPER_TOKENS = 18;
export const DEFAULT_PREFLIGHT_CONTEXT_WINDOW = 200_000;
export const MAX_TEXT_READ_BYTES = 1024 * 1024; // 1 MiB safety cap per instruction/skill file
export const MAX_CONFIG_JSON_BYTES = 2 * 1024 * 1024; // 2 MiB default cap for project JSON configs
export const MAX_CLAUDE_JSON_BYTES = 32 * 1024 * 1024; // 32 MiB cap for heavy ~/.claude.json files
const MAX_RULE_FILES_PER_DIR = 200;
const MAX_SKILLS_PER_DIR = 250;

export const PREFLIGHT_METHODOLOGY =
  `Instructions and skill frontmatter use character/byte token heuristics; each configured MCP server is estimated at ~${MCP_TOKENS_PER_SERVER_HEURISTIC} tokens for Turn-0 tool schema injection (actual schema sizes vary by server). Strictly read-only; env vars, headers, API keys, and auth tokens are never read into output.`;

function safeRealpath(p) {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

function safeStat(p) {
  try {
    return fs.statSync(p);
  } catch {
    return null;
  }
}

function readCappedText(filePath, maxBytes = MAX_TEXT_READ_BYTES) {
  const st = safeStat(filePath);
  if (!st || !st.isFile()) return null;
  const readSize = Math.min(st.size, maxBytes);
  const buf = Buffer.allocUnsafe(readSize);
  const fd = fs.openSync(filePath, 'r');
  try {
    const bytesRead = fs.readSync(fd, buf, 0, readSize, 0);
    return {
      text: buf.subarray(0, bytesRead).toString('utf8'),
      bytes: st.size,
      truncated: st.size > maxBytes
    };
  } finally {
    fs.closeSync(fd);
  }
}

function collectFilesRecursive(dirPath, filterFn, limit = MAX_RULE_FILES_PER_DIR) {
  const out = [];
  if (!safeStat(dirPath)?.isDirectory()) return out;

  const stack = [dirPath];
  while (stack.length > 0 && out.length < limit) {
    const curr = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(curr, { withFileTypes: true });
    } catch {
      continue;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      if (out.length >= limit) break;
      if (ent.name === 'node_modules' || ent.name === '.git') continue;
      const full = path.join(curr, ent.name);
      if (ent.isDirectory()) {
        stack.push(full);
      } else if (ent.isFile() && filterFn(full, ent.name)) {
        out.push(full);
      }
    }
  }
  return out;
}

/**
 * Parse YAML frontmatter name & description from a SKILL.md without evaluating code.
 * Always scrubs secret-like patterns from description text.
 */
function parseSkillFrontmatter(text, fallbackName) {
  let name = fallbackName;
  let description = '';
  let frontmatterRaw = '';

  const match = text.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (match) {
    frontmatterRaw = match[1];
    const lines = frontmatterRaw.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const nameMatch = line.match(/^\s*name\s*:\s*(.+?)\s*$/);
      if (nameMatch) {
        name = nameMatch[1].replace(/^['"]|['"]$/g, '').trim() || fallbackName;
        continue;
      }
      const descMatch = line.match(/^\s*description\s*:\s*(.*)$/);
      if (descMatch) {
        const val = descMatch[1].trim();
        if (val === '|' || val === '>' || val === '|-' || val === '>-') {
          const block = [];
          for (let j = i + 1; j < lines.length; j++) {
            if (/^\s+/.test(lines[j])) {
              block.push(lines[j].trim());
              i = j;
            } else {
              break;
            }
          }
          description = block.join(' ').trim();
        } else {
          description = val.replace(/^['"]|['"]$/g, '').trim();
        }
      }
    }
  }

  return {
    name: redactSecrets(name).slice(0, 120),
    description: redactSecrets(description).slice(0, 400),
    frontmatterBytes: Buffer.byteLength(frontmatterRaw, 'utf8')
  };
}

/**
 * Extract ONLY MCP server names and transport kinds from a JSON config file.
 * Explicitly ignores `env`, `headers`, `Authorization`, `args`, and raw URLs.
 */
function parseJsonMcpServers(filePath, targetDirCanonical, opts = {}) {
  const maxBytes = Number.isFinite(opts.maxBytes) && opts.maxBytes > 0 ? opts.maxBytes : MAX_CONFIG_JSON_BYTES;
  const read = readCappedText(filePath, maxBytes);
  if (!read) return { servers: [], warning: null };
  if (read.truncated) {
    return {
      servers: [],
      warning: {
        code: 'truncated',
        message: `Config file (${(read.bytes / (1024 * 1024)).toFixed(1)} MiB) exceeded ${(maxBytes / (1024 * 1024)).toFixed(1)} MiB read cap; MCP servers in this file could not be parsed.`
      }
    };
  }
  let parsed;
  try {
    parsed = JSON.parse(read.text);
  } catch {
    return {
      servers: [],
      warning: {
        code: 'parse_failed',
        message: 'Failed to parse JSON config; MCP servers in this file were skipped.'
      }
    };
  }
  if (!parsed || typeof parsed !== 'object') return { servers: [], warning: null };

  const found = [];

  function harvestMap(serverMap, extraScopeTag) {
    if (!serverMap || typeof serverMap !== 'object' || Array.isArray(serverMap)) return;
    for (const [serverName, cfg] of Object.entries(serverMap)) {
      if (!serverName || typeof cfg !== 'object' || cfg === null) continue;
      // Only inspect structural keys — NEVER copy env, headers, tokens, or args values.
      let transport = 'configured';
      if (typeof cfg.type === 'string' && cfg.type.trim()) {
        const t = cfg.type.trim().toLowerCase();
        if (['stdio', 'http', 'sse', 'streamable-http', 'streamable_http', 'websocket'].includes(t)) {
          transport = t;
        }
      } else if (typeof cfg.url === 'string' && cfg.url.trim()) {
        transport = 'http/sse';
      } else if (typeof cfg.command === 'string' && cfg.command.trim()) {
        transport = 'stdio';
      }
      found.push({
        serverName: redactSecrets(serverName).slice(0, 120),
        transport,
        disabled: Boolean(cfg.disabled === true || cfg.enabled === false),
        scopeTag: extraScopeTag || null
      });
    }
  }

  if (parsed.mcpServers) harvestMap(parsed.mcpServers, null);
  if (parsed.mcp?.servers) harvestMap(parsed.mcp.servers, null);

  // In ~/.claude.json, Claude Code also stores per-project mcpServers under `projects[projectPath].mcpServers`
  if (parsed.projects && typeof parsed.projects === 'object' && targetDirCanonical) {
    for (const [projPath, projCfg] of Object.entries(parsed.projects)) {
      if (!projCfg || typeof projCfg !== 'object' || !projCfg.mcpServers) continue;
      const projCanonical = safeRealpath(projPath);
      if (
        projCanonical === targetDirCanonical ||
        targetDirCanonical.startsWith(projCanonical + path.sep)
      ) {
        harvestMap(projCfg.mcpServers, 'project-in-user-config');
      }
    }
  }

  return { servers: found, warning: null };
}

/**
 * Extract ONLY `[mcp_servers.<name>]` headers and optional transport hints from TOML
 * (e.g. ~/.codex/config.toml). Never extracts env, bearer_token, headers, or credentials.
 */
function parseTomlMcpServers(filePath, opts = {}) {
  const maxBytes = Number.isFinite(opts.maxBytes) && opts.maxBytes > 0 ? opts.maxBytes : MAX_TEXT_READ_BYTES;
  const read = readCappedText(filePath, maxBytes);
  if (!read) return { servers: [], warning: null };

  const servers = new Map();
  const lines = read.text.split(/\r?\n/);
  let currentServer = null;
  let inDirectServerSection = false;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;

    if (line.startsWith('[')) {
      // Match [mcp_servers.foo], [mcp_servers."foo"], or [mcp_servers.foo.env]
      const secMatch = line.match(/^\[\s*mcp_servers\.("([^"]+)"|'([^']+)'|([A-Za-z0-9_-]+))(?:\.(.+?))?\s*\]$/);
      if (secMatch) {
        const name = (secMatch[2] || secMatch[3] || secMatch[4] || '').trim();
        const subTable = secMatch[5] ? secMatch[5].trim() : null;
        if (name) {
          if (!servers.has(name)) {
            servers.set(name, {
              serverName: redactSecrets(name).slice(0, 120),
              transport: 'configured',
              disabled: false
            });
          }
          currentServer = servers.get(name);
          inDirectServerSection = !subTable;
          continue;
        }
      }
      currentServer = null;
      inDirectServerSection = false;
      continue;
    }

    if (currentServer && inDirectServerSection) {
      // Only inspect safe structural metadata keys (command / url / enabled) — NEVER read values of env/token/header keys.
      if (/^url\s*=/.test(line)) {
        currentServer.transport = 'http/sse';
      } else if (/^command\s*=/.test(line)) {
        currentServer.transport = 'stdio';
      } else if (/^enabled\s*=\s*false\b/i.test(line)) {
        currentServer.disabled = true;
      }
    }
  }

  const warning = read.truncated
    ? {
        code: 'truncated',
        message: `TOML config (${(read.bytes / (1024 * 1024)).toFixed(1)} MiB) exceeded ${(maxBytes / (1024 * 1024)).toFixed(1)} MiB read cap; trailing MCP servers may be omitted.`
      }
    : null;

  return { servers: [...servers.values()], warning };
}

function formatDisplayPath(filePath, targetDir, homeDir) {
  const resolvedTarget = path.resolve(targetDir);
  if (filePath === resolvedTarget) return '.';
  if (filePath.startsWith(resolvedTarget + path.sep)) {
    return path.relative(resolvedTarget, filePath).split(path.sep).join('/');
  }
  if (homeDir && filePath.startsWith(homeDir + path.sep)) {
    return '~/' + path.relative(homeDir, filePath).split(path.sep).join('/');
  }
  return filePath;
}

/**
 * Walk upward from targetDir up to the nearest git root (bounded, never above homeDir).
 */
function findParentProjectDirs(targetDir, homeDir) {
  const parents = [];
  const homeResolved = homeDir ? safeRealpath(homeDir) : null;
  let curr = safeRealpath(targetDir);

  for (let depth = 0; depth < 6; depth++) {
    if (safeStat(path.join(curr, '.git'))) {
      // Stop walking once we reach git root
      break;
    }
    const parent = path.dirname(curr);
    if (!parent || parent === curr) break;
    if (homeResolved && parent === homeResolved) break;
    parents.push(parent);
    curr = parent;
    if (safeStat(path.join(curr, '.git'))) break;
  }

  return parents;
}

/**
 * Scan Turn-0 static context tax for a workspace directory.
 *
 * @param {string} [targetDir]
 * @param {{
 *   includeHome?: boolean,
 *   homeDir?: string,
 *   contextWindow?: number
 * }} [options]
 */
export function scanTurn0Preflight(targetDir = process.cwd(), options = {}) {
  const resolvedTarget = safeRealpath(path.resolve(targetDir));
  const includeHome = options.includeHome !== false;
  const homeDir = includeHome ? safeRealpath(options.homeDir || os.homedir()) : null;
  const contextWindow = Number.isFinite(options.contextWindow) && options.contextWindow > 0
    ? options.contextWindow
    : DEFAULT_PREFLIGHT_CONTEXT_WINDOW;
  const maxConfigBytes = Number.isFinite(options.maxConfigBytes) && options.maxConfigBytes > 0
    ? options.maxConfigBytes
    : MAX_CONFIG_JSON_BYTES;
  const maxClaudeJsonBytes = Number.isFinite(options.maxClaudeJsonBytes) && options.maxClaudeJsonBytes > 0
    ? options.maxClaudeJsonBytes
    : MAX_CLAUDE_JSON_BYTES;

  const seenFilePaths = new Set();
  const instructions = [];
  const skills = [];
  const mcpByName = new Map();
  const warnings = [];

  function pushWarning(code, filePath, message) {
    const displayPath = formatDisplayPath(safeRealpath(filePath), resolvedTarget, homeDir);
    warnings.push({ code, path: displayPath, message });
  }

  function addInstructionFile(filePath, scope, kind) {
    const canonical = safeRealpath(filePath);
    if (seenFilePaths.has(canonical)) return;
    const read = readCappedText(filePath);
    if (!read) return;
    seenFilePaths.add(canonical);

    const estimatedTokens = estimateTokens(read.text);
    const displayPath = formatDisplayPath(canonical, resolvedTarget, homeDir);
    if (read.truncated) {
      pushWarning(
        'truncated',
        canonical,
        `Instruction file (${(read.bytes / (1024 * 1024)).toFixed(1)} MiB) exceeded 1.0 MiB read cap; token estimate covers only the leading prefix.`
      );
    }
    instructions.push({
      category: 'instruction',
      kind,
      label: displayPath,
      path: displayPath,
      scope,
      bytes: read.bytes,
      estimatedTokens,
      windowPct: Number(((estimatedTokens / contextWindow) * 100).toFixed(2)),
      truncated: read.truncated
    });
  }

  function scanInstructionRoot(rootDir, scope) {
    const fixedCandidates = [
      { rel: 'CLAUDE.md', kind: 'claude-instructions' },
      { rel: 'CLAUDE.local.md', kind: 'claude-local-instructions' },
      { rel: path.join('.claude', 'CLAUDE.md'), kind: 'claude-instructions' },
      { rel: 'AGENTS.md', kind: 'agents-instructions' },
      { rel: 'AGENTS.override.md', kind: 'agents-override' },
      { rel: '.cursorrules', kind: 'cursor-rules' }
    ];
    for (const c of fixedCandidates) {
      addInstructionFile(path.join(rootDir, c.rel), scope, c.kind);
    }

    const claudeRulesDir = path.join(rootDir, '.claude', 'rules');
    for (const f of collectFilesRecursive(claudeRulesDir, (_full, name) => /\.md$/i.test(name))) {
      addInstructionFile(f, scope, 'claude-rule');
    }

    const cursorRulesDir = path.join(rootDir, '.cursor', 'rules');
    for (const f of collectFilesRecursive(cursorRulesDir, (_full, name) => /\.(?:md|mdc|txt)$/i.test(name))) {
      addInstructionFile(f, scope, 'cursor-rule');
    }
  }

  function scanSkillsDir(skillsRoot, scope, sourceKind) {
    if (!safeStat(skillsRoot)?.isDirectory()) return;
    let entries;
    try {
      entries = fs.readdirSync(skillsRoot, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      if (skills.length >= MAX_SKILLS_PER_DIR) break;
      if (!ent.isDirectory() && !ent.isSymbolicLink()) continue;
      const skillFile = path.join(skillsRoot, ent.name, 'SKILL.md');
      const canonical = safeRealpath(skillFile);
      if (seenFilePaths.has(canonical)) continue;
      const read = readCappedText(skillFile);
      if (!read) continue;
      seenFilePaths.add(canonical);

      const fm = parseSkillFrontmatter(read.text, ent.name);
      const preloadTokens = estimateTokens(`${fm.name}: ${fm.description}`) + SKILL_ENTRY_WRAPPER_TOKENS;
      const fullBodyTokens = estimateTokens(read.text);
      const displayPath = formatDisplayPath(canonical, resolvedTarget, homeDir);

      skills.push({
        category: 'skill',
        kind: sourceKind,
        name: fm.name,
        label: fm.name,
        descriptionPreview: fm.description.slice(0, 140),
        path: displayPath,
        scope,
        bytes: read.bytes,
        preloadTokens,
        fullBodyTokens,
        estimatedTokens: preloadTokens,
        windowPct: Number(((preloadTokens / contextWindow) * 100).toFixed(2))
      });
    }
  }

  function addMcpServers(list, sourceFile, scope) {
    const displaySource = formatDisplayPath(safeRealpath(sourceFile), resolvedTarget, homeDir);
    for (const srv of list) {
      if (srv.disabled) continue;
      const key = srv.serverName;
      if (!mcpByName.has(key)) {
        mcpByName.set(key, {
          category: 'mcp',
          kind: 'mcp-server',
          serverName: srv.serverName,
          label: `mcp:${srv.serverName}`,
          transport: srv.transport,
          scope,
          sources: [displaySource],
          path: displaySource,
          bytes: 0,
          estimatedTokens: MCP_TOKENS_PER_SERVER_HEURISTIC,
          windowPct: Number(((MCP_TOKENS_PER_SERVER_HEURISTIC / contextWindow) * 100).toFixed(2))
        });
      } else {
        const existing = mcpByName.get(key);
        if (!existing.sources.includes(displaySource)) {
          existing.sources.push(displaySource);
        }
        if (existing.transport === 'configured' && srv.transport !== 'configured') {
          existing.transport = srv.transport;
        }
      }
    }
  }

  // 1. Project target directory
  scanInstructionRoot(resolvedTarget, 'project');
  scanSkillsDir(path.join(resolvedTarget, '.claude', 'skills'), 'project', 'claude-skill');
  scanSkillsDir(path.join(resolvedTarget, '.agents', 'skills'), 'project', 'agents-skill');

  function addMcpFromJson(cfgFile, scope, maxBytes) {
    if (!safeStat(cfgFile)?.isFile()) return;
    const { servers, warning } = parseJsonMcpServers(cfgFile, resolvedTarget, { maxBytes });
    if (warning) pushWarning(warning.code, cfgFile, warning.message);
    if (servers.length > 0) addMcpServers(servers, cfgFile, scope);
  }

  const projectMcpJsonCandidates = [
    path.join(resolvedTarget, '.mcp.json'),
    path.join(resolvedTarget, '.claude', 'settings.json'),
    path.join(resolvedTarget, '.claude', 'settings.local.json'),
    path.join(resolvedTarget, '.cursor', 'mcp.json')
  ];
  for (const cfgFile of projectMcpJsonCandidates) {
    addMcpFromJson(cfgFile, 'project', maxConfigBytes);
  }

  // 2. Parent directories up to git root + Home directories (strictly disabled when --no-home)
  if (includeHome) {
    const parentDirs = findParentProjectDirs(resolvedTarget, homeDir);
    for (const pDir of parentDirs) {
      scanInstructionRoot(pDir, 'parent');
    }

    if (homeDir) {
      // Home instructions
      addInstructionFile(path.join(homeDir, '.claude', 'CLAUDE.md'), 'user', 'claude-user-instructions');
      addInstructionFile(path.join(homeDir, '.codex', 'AGENTS.md'), 'user', 'codex-user-instructions');
      addInstructionFile(path.join(homeDir, '.codex', 'AGENTS.override.md'), 'user', 'codex-user-override');
      addInstructionFile(path.join(homeDir, '.agents', 'AGENTS.md'), 'user', 'agents-user-instructions');

      for (const f of collectFilesRecursive(path.join(homeDir, '.claude', 'rules'), (_full, name) => /\.md$/i.test(name))) {
        addInstructionFile(f, 'user', 'claude-user-rule');
      }

      // Home skills
      scanSkillsDir(path.join(homeDir, '.claude', 'skills'), 'user', 'claude-user-skill');
      scanSkillsDir(path.join(homeDir, '.agents', 'skills'), 'user', 'agents-user-skill');

      // Home MCP configs (~/.claude.json can legitimately grow past 2 MiB for heavy Claude Code users)
      addMcpFromJson(path.join(homeDir, '.claude.json'), 'user', maxClaudeJsonBytes);
      addMcpFromJson(path.join(homeDir, '.claude', 'settings.json'), 'user', maxConfigBytes);
      addMcpFromJson(path.join(homeDir, '.claude', 'settings.local.json'), 'user', maxConfigBytes);

      const codexToml = path.join(homeDir, '.codex', 'config.toml');
      if (safeStat(codexToml)?.isFile()) {
        const { servers, warning } = parseTomlMcpServers(codexToml);
        if (warning) pushWarning(warning.code, codexToml, warning.message);
        if (servers.length > 0) addMcpServers(servers, codexToml, 'user');
      }
    }
  }

  const mcp = [...mcpByName.values()].sort((a, b) => a.serverName.localeCompare(b.serverName));
  instructions.sort((a, b) => b.estimatedTokens - a.estimatedTokens);
  skills.sort((a, b) => b.preloadTokens - a.preloadTokens);

  const instructionsTokens = instructions.reduce((s, x) => s + x.estimatedTokens, 0);
  const skillsPreloadTokens = skills.reduce((s, x) => s + x.preloadTokens, 0);
  const skillsFullBodyTokens = skills.reduce((s, x) => s + x.fullBodyTokens, 0);
  const mcpEstimatedTokens = mcp.reduce((s, x) => s + x.estimatedTokens, 0);
  const totalEstimatedTokens = instructionsTokens + skillsPreloadTokens + mcpEstimatedTokens;
  const windowPct = Number(((totalEstimatedTokens / contextWindow) * 100).toFixed(2));

  const allContributors = [...instructions, ...skills, ...mcp]
    .sort((a, b) => b.estimatedTokens - a.estimatedTokens);

  const topContributors = allContributors.slice(0, 10).map((item) => ({
    category: item.category,
    label: item.label,
    scope: item.scope,
    path: item.path,
    bytes: item.bytes,
    estimatedTokens: item.estimatedTokens,
    windowPct: item.windowPct
  }));

  const recommendations = [];
  if (instructionsTokens > 4_000) {
    const largest = instructions[0];
    recommendations.push(
      `Static instructions consume ~${instructionsTokens.toLocaleString()}t (${largest ? `largest: ${largest.label} at ${largest.estimatedTokens.toLocaleString()}t` : 'multiple files'}). Move task-specific playbooks out of always-loaded CLAUDE.md/AGENTS.md into on-demand skills.`
    );
  }
  if (mcp.length > 5) {
    recommendations.push(
      `${mcp.length} MCP servers are active (~${mcpEstimatedTokens.toLocaleString()}t heuristic schema overhead). Disable project-unused MCP servers per workspace to shrink Turn-0 tool definitions.`
    );
  }
  if (skills.length > 15 || skillsPreloadTokens > 2_000) {
    recommendations.push(
      `${skills.length} skills preload ~${skillsPreloadTokens.toLocaleString()}t of frontmatter descriptions (${skillsFullBodyTokens.toLocaleString()}t if all invoked). Keep skill descriptions concise (<150 chars) and prune unused global skills.`
    );
  }
  if (windowPct >= 10) {
    recommendations.push(
      `Turn-0 static context tax uses ${windowPct}% of a ${Math.round(contextWindow / 1000)}k context window before your first prompt. Trimming static bloat improves both prompt-cache stability and reasoning headroom.`
    );
  }
  if (recommendations.length === 0) {
    recommendations.push(
      totalEstimatedTokens === 0
        ? 'No static instruction files, skills, or MCP server configs detected in the scanned scope.'
        : `Lean Turn-0 footprint (~${totalEstimatedTokens.toLocaleString()}t, ${windowPct}% of ${Math.round(contextWindow / 1000)}k window).`
    );
  }

  return {
    targetDir: resolvedTarget,
    includeHome,
    contextWindow,
    methodology: PREFLIGHT_METHODOLOGY,
    totals: {
      estimatedTokens: totalEstimatedTokens,
      windowPct,
      instructionsTokens,
      skillsPreloadTokens,
      skillsFullBodyTokens,
      mcpEstimatedTokens,
      instructionFilesCount: instructions.length,
      skillsCount: skills.length,
      mcpServersCount: mcp.length
    },
    categories: {
      instructions,
      skills,
      mcp
    },
    topContributors,
    recommendations,
    warnings
  };
}
