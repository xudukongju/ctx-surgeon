import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { peekSession } from './adapters/index.mjs';
import { inferClaudeSubagentFromPath } from './adapters/claude.mjs';
import { inferKikiSessionIdentity } from './adapters/kiki.mjs';

/**
 * Recursively collect `.jsonl` files under a directory without following symlinks into cycles.
 * @param {string} rootDir
 * @param {(fullPath: string) => boolean} filterFn
 * @param {string[]} out
 * @param {number} [depth=0]
 */
async function walkJsonl(rootDir, filterFn, out, depth = 0) {
  if (depth > 8) return;
  let entries;
  try {
    entries = await fs.promises.readdir(rootDir, { withFileTypes: true });
  } catch {
    return;
  }

  for (const entry of entries) {
    if (entry.name.startsWith('.') && depth > 0) continue;
    const full = path.join(rootDir, entry.name);
    if (entry.isDirectory()) {
      await walkJsonl(full, filterFn, out, depth + 1);
    } else if (entry.isFile() && entry.name.endsWith('.jsonl')) {
      if (filterFn(full)) out.push(full);
    }
  }
}

/**
 * Default local search roots per agent.
 * @param {string} [homeDir]
 */
export function getDefaultAgentRoots(homeDir = os.homedir()) {
  return {
    claude: [path.join(homeDir, '.claude', 'projects')],
    codex: [
      path.join(homeDir, '.codex', 'sessions'),
      path.join(homeDir, '.codex', 'archived_sessions')
    ],
    kiki: [
      path.join(homeDir, '.kiki', 'homes'),
      path.join(homeDir, '.kiki', 'sessions')
    ]
  };
}

/**
 * Discover sibling subagent logs for a given main session JSONL file:
 * - Claude Code: `<dir>/<sessionId>/subagents/*.jsonl` (and `<dir>/<fileStem>/subagents/*.jsonl`)
 * - Kiki: `<sessionDir>/agents/<agentDir>/wire.jsonl` where `<agentDir> !== 'main'`
 *
 * @param {string} parentFilePath
 * @param {string | null} [parentSessionId]
 * @returns {Promise<string[]>}
 */
export async function findSiblingSubagentFiles(parentFilePath, parentSessionId = null) {
  if (!parentFilePath || typeof parentFilePath !== 'string') return [];
  const resolved = path.resolve(parentFilePath);
  const found = new Set();

  // Kiki layout: .../agents/main/wire.jsonl -> sibling .../agents/<agentDir>/wire.jsonl
  if (path.basename(resolved) === 'wire.jsonl') {
    const kikiInfo = inferKikiSessionIdentity(resolved);
    if (kikiInfo.agentDir === 'main' && kikiInfo.agentsRootDir) {
      try {
        const entries = await fs.promises.readdir(kikiInfo.agentsRootDir, { withFileTypes: true });
        for (const entry of entries) {
          if (!entry.isDirectory() || entry.name === 'main' || entry.name.startsWith('.')) continue;
          const wirePath = path.join(kikiInfo.agentsRootDir, entry.name, 'wire.jsonl');
          try {
            const st = await fs.promises.stat(wirePath);
            if (st.isFile() && st.size > 0) found.add(wirePath);
          } catch {
            // Skip missing/unreadable sibling wire.jsonl
          }
        }
      } catch {
        // Ignore unreadable agents directory
      }
      return [...found].sort();
    }
  }

  // Claude layout: <dir>/<sessionId>/subagents/*.jsonl
  const dir = path.dirname(resolved);
  const stem = path.basename(resolved, '.jsonl');
  const folderNames = new Set([stem]);
  if (parentSessionId && typeof parentSessionId === 'string') {
    folderNames.add(parentSessionId);
  }

  for (const name of folderNames) {
    if (!name || name.includes('/') || name.includes('\\') || name.includes('..')) continue;
    const subDir = path.join(dir, name, 'subagents');
    let entries;
    try {
      entries = await fs.promises.readdir(subDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.isFile() && entry.name.endsWith('.jsonl')) {
        found.add(path.join(subDir, entry.name));
      }
    }
  }

  return [...found].sort();
}

function parentDirKey(projectDir, sessionId) {
  return `${path.resolve(projectDir)}::${sessionId}`;
}

/**
 * Derive parent key for path-identifiable subagent files:
 * - Claude: `<projectDir>/<parentSessionId>/subagents/agent-<id>.jsonl`
 * - Kiki: `<sessionDir>/agents/<agentDir>/wire.jsonl` where `<agentDir> !== 'main'`
 *
 * @param {string} filePath
 */
function extractPathParentInfo(filePath) {
  const claudeSub = inferClaudeSubagentFromPath(filePath);
  if (claudeSub.isSidechain && claudeSub.parentSessionId) {
    const subagentsDir = path.dirname(filePath);
    const sessionFolder = path.dirname(subagentsDir);
    const projectDir = path.dirname(sessionFolder);
    return {
      kind: 'claude',
      parentSessionId: claudeSub.parentSessionId,
      agentId: claudeSub.agentId,
      projectDir,
      key: parentDirKey(projectDir, claudeSub.parentSessionId)
    };
  }

  if (path.basename(filePath) === 'wire.jsonl') {
    const kikiInfo = inferKikiSessionIdentity(filePath);
    if (kikiInfo.isSidechain && kikiInfo.parentSessionId && kikiInfo.agentsRootDir) {
      return {
        kind: 'kiki',
        parentSessionId: kikiInfo.parentSessionId,
        agentId: kikiInfo.agentId,
        projectDir: kikiInfo.agentsRootDir,
        key: parentDirKey(kikiInfo.agentsRootDir, kikiInfo.parentSessionId)
      };
    }
  }

  return null;
}

/**
 * Discover local Claude Code, Codex CLI, and Kiki session files quickly.
 * Only peeks head & tail metadata bytes during listing (never full-parses hundreds of large files).
 *
 * By default (`includeSubagents: false`), Claude `<sessionId>/subagents/agent-*.jsonl` and
 * `isSidechain: true` files are grouped onto their parent session's `subagentFiles[]` instead of
 * polluting the top-level list. Orphan subagents whose parent session file does not exist are kept
 * with `orphanSubagent: true` so no data is silently lost.
 *
 * @param {{
 *   agent?: 'all' | 'claude' | 'codex' | 'kiki',
 *   dir?: string,
 *   file?: string,
 *   limit?: number,
 *   sort?: 'mtime' | 'size',
 *   homeDir?: string,
 *   includeSubagents?: boolean
 * }} [options]
 */
export async function discoverSessions(options = {}) {
  const agentFilter = options.agent && options.agent !== 'all' ? options.agent : null;
  const limit = Number(options.limit) > 0 ? Number(options.limit) : 40;
  const sortMode = options.sort === 'size' ? 'size' : 'mtime';
  const includeSubagents = Boolean(options.includeSubagents);

  /** @type {Array<{ filePath: string, knownAgent?: 'claude'|'codex'|'kiki' }>} */
  const candidates = [];

  if (options.file) {
    const resolved = path.resolve(options.file);
    if (fs.existsSync(resolved)) {
      candidates.push({ filePath: resolved, knownAgent: agentFilter || undefined });
    }
  } else if (options.dir) {
    const resolvedDir = path.resolve(options.dir);
    const found = [];
    await walkJsonl(resolvedDir, () => true, found);
    for (const fp of found) {
      candidates.push({ filePath: fp, knownAgent: agentFilter || undefined });
    }
  } else {
    const roots = getDefaultAgentRoots(options.homeDir);

    if (!agentFilter || agentFilter === 'claude') {
      for (const root of roots.claude) {
        const found = [];
        await walkJsonl(root, () => true, found);
        for (const fp of found) candidates.push({ filePath: fp, knownAgent: 'claude' });
      }
    }

    if (!agentFilter || agentFilter === 'codex') {
      for (const root of roots.codex) {
        const found = [];
        await walkJsonl(root, () => true, found);
        for (const fp of found) candidates.push({ filePath: fp, knownAgent: 'codex' });
      }
    }

    if (!agentFilter || agentFilter === 'kiki') {
      for (const root of roots.kiki) {
        const found = [];
        await walkJsonl(root, (fp) => path.basename(fp) === 'wire.jsonl', found);
        for (const fp of found) candidates.push({ filePath: fp, knownAgent: 'kiki' });
      }
    }
  }

  // Stat first to sort and group BEFORE peeking head/tail bytes
  const statted = [];
  await Promise.all(candidates.map(async (c) => {
    try {
      const st = await fs.promises.stat(c.filePath);
      if (st.size === 0) return;
      statted.push({ ...c, size: st.size, mtimeMs: st.mtimeMs });
    } catch {
      // Skip vanished or unreadable files
    }
  }));

  // Partition path-identifiable subagents vs primary session files
  const primaryCandidates = [];
  const pathSubagents = [];
  /** @type {Map<string, Array<typeof statted[number]>>} */
  const subagentsByParentKey = new Map();
  /** @type {Map<string, Array<typeof statted[number]>>} */
  const subagentsByParentId = new Map();
  /** @type {Set<string>} */
  const allPrimaryKeys = new Set();
  /** @type {Set<string>} */
  const allPrimaryStems = new Set();

  for (const item of statted) {
    const pInfo = extractPathParentInfo(item.filePath);
    if (pInfo) {
      pathSubagents.push({ ...item, pInfo });
      if (!subagentsByParentKey.has(pInfo.key)) subagentsByParentKey.set(pInfo.key, []);
      subagentsByParentKey.get(pInfo.key).push(item);
      if (!subagentsByParentId.has(pInfo.parentSessionId)) subagentsByParentId.set(pInfo.parentSessionId, []);
      subagentsByParentId.get(pInfo.parentSessionId).push(item);
    } else {
      primaryCandidates.push(item);
      if (path.basename(item.filePath) === 'wire.jsonl') {
        const kikiInfo = inferKikiSessionIdentity(item.filePath);
        const keyRoot = kikiInfo.agentsRootDir || path.dirname(item.filePath);
        allPrimaryKeys.add(parentDirKey(keyRoot, kikiInfo.sessionId));
        allPrimaryStems.add(kikiInfo.sessionId);
      } else {
        const stem = path.basename(item.filePath, '.jsonl');
        allPrimaryKeys.add(parentDirKey(path.dirname(item.filePath), stem));
        allPrimaryStems.add(stem);
      }
    }
  }

  const sortItems = (arr) => arr.sort((a, b) => sortMode === 'size' ? (b.size - a.size) : (b.mtimeMs - a.mtimeMs));
  const sortSessionEntries = (arr) => arr.sort((a, b) => sortMode === 'size'
    ? ((b.fileSize || 0) - (a.fileSize || 0))
    : ((b.mtimeMs || 0) - (a.mtimeMs || 0)));

  const attachSubagentFields = (meta, subFiles = [], isOrphan = false) => {
    const uniqueSub = [...new Set(subFiles)].sort();
    return {
      ...meta,
      isSidechain: Boolean(meta.isSidechain),
      agentId: meta.agentId ?? null,
      parentSessionId: meta.parentSessionId ?? null,
      orphanSubagent: isOrphan,
      subagentFiles: uniqueSub,
      subagentCount: uniqueSub.length
    };
  };

  const resolveSubagentFilesForParent = (meta) => {
    const matched = [];
    if (meta.agent === 'kiki' || path.basename(meta.filePath) === 'wire.jsonl') {
      const kikiInfo = inferKikiSessionIdentity(meta.filePath);
      if (kikiInfo.agentsRootDir) {
        const k = parentDirKey(kikiInfo.agentsRootDir, meta.sessionId || kikiInfo.sessionId);
        const list = subagentsByParentKey.get(k);
        if (list) {
          for (const s of list) matched.push(s.filePath);
        }
      }
      return matched;
    }

    const dir = path.dirname(meta.filePath);
    const stem = path.basename(meta.filePath, '.jsonl');
    const keysToCheck = [
      parentDirKey(dir, meta.sessionId),
      parentDirKey(dir, stem)
    ];
    for (const k of keysToCheck) {
      const list = subagentsByParentKey.get(k);
      if (list) {
        for (const s of list) matched.push(s.filePath);
      }
    }
    return matched;
  };

  if (includeSubagents) {
    const allSorted = sortItems([...statted]);
    const top = allSorted.slice(0, limit);
    const sessions = [];
    for (const item of top) {
      try {
        const meta = await peekSession(item.filePath, item.knownAgent);
        if (agentFilter && meta.agent !== agentFilter) continue;
        const subFiles = meta.isSidechain ? [] : resolveSubagentFilesForParent(meta);
        sessions.push(attachSubagentFields(meta, subFiles, false));
      } catch {
        // Skip malformed/unreadable file
      }
    }
    return {
      totalDiscovered: statted.length,
      totalSubagentsGrouped: pathSubagents.length,
      returned: sessions.length,
      sessions
    };
  }

  // Default grouped mode: keep top-level sessions clean and attach subagents onto parents
  sortItems(primaryCandidates);

  const sessions = [];
  /** @type {Map<string, number>} */
  const sessionIndexById = new Map();
  /** @type {Array<object>} */
  const inlineSidechains = [];

  for (const item of primaryCandidates) {
    if (sessions.length >= limit) break;
    try {
      const meta = await peekSession(item.filePath, item.knownAgent);
      if (agentFilter && meta.agent !== agentFilter) continue;

      if (meta.isSidechain) {
        inlineSidechains.push(meta);
        continue;
      }

      const subFiles = resolveSubagentFilesForParent(meta);
      const enriched = attachSubagentFields(meta, subFiles, false);
      sessionIndexById.set(enriched.sessionId, sessions.length);
      const stem = path.basename(enriched.filePath, '.jsonl');
      if (stem !== 'wire' && !sessionIndexById.has(stem)) {
        sessionIndexById.set(stem, sessions.length);
      }
      sessions.push(enriched);
    } catch {
      // Skip malformed/unreadable file
    }
  }

  let groupedCount = 0;

  // Attach any top-level isSidechain files to their parent session; retain unattached ones
  // as orphans (including when the parent exists on disk but was excluded by `limit`).
  const orphanSidechains = [];
  for (const sc of inlineSidechains) {
    const targetParentId = sc.parentSessionId || sc.sessionId;
    const parentIdx = targetParentId ? sessionIndexById.get(targetParentId) : undefined;
    if (parentIdx !== undefined && sessions[parentIdx].filePath !== sc.filePath) {
      const p = sessions[parentIdx];
      const next = [...new Set([...p.subagentFiles, sc.filePath])].sort();
      p.subagentFiles = next;
      p.subagentCount = next.length;
      groupedCount++;
    } else {
      orphanSidechains.push(sc);
    }
  }

  // Detect orphan path-based subagents whose parent JSONL does not exist anywhere on disk
  const orphanPathCandidates = [];
  for (const sub of pathSubagents) {
    const hasParent = sub.pInfo.kind === 'kiki'
      ? allPrimaryKeys.has(sub.pInfo.key)
      : (allPrimaryKeys.has(sub.pInfo.key) || allPrimaryStems.has(sub.pInfo.parentSessionId));
    if (hasParent) {
      groupedCount++;
    } else {
      orphanPathCandidates.push(sub);
    }
  }
  sortItems(orphanPathCandidates);

  const orphanEntries = orphanSidechains.map((sc) => attachSubagentFields(sc, [], true));

  const pathOrphanCutoff = sessions.length >= limit
    ? (sortMode === 'size' ? (sessions[sessions.length - 1].fileSize || 0) : (sessions[sessions.length - 1].mtimeMs || 0))
    : -Infinity;
  let peekedPathOrphans = 0;
  for (const item of orphanPathCandidates) {
    if (peekedPathOrphans >= limit) break;
    const metric = sortMode === 'size' ? item.size : item.mtimeMs;
    if (metric <= pathOrphanCutoff && sessions.length + orphanEntries.length >= limit) break;
    try {
      const meta = await peekSession(item.filePath, item.knownAgent);
      if (agentFilter && meta.agent !== agentFilter) continue;
      orphanEntries.push(attachSubagentFields(meta, [], true));
      peekedPathOrphans++;
    } catch {
      // Skip malformed/unreadable file
    }
  }

  const finalSessions = orphanEntries.length > 0
    ? sortSessionEntries([...sessions, ...orphanEntries]).slice(0, limit)
    : sessions;

  return {
    totalDiscovered: statted.length,
    totalSubagentsGrouped: groupedCount,
    returned: finalSessions.length,
    sessions: finalSessions
  };
}
