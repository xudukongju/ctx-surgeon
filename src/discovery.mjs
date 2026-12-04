import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { peekSession } from './adapters/index.mjs';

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
 * Discover local Claude Code, Codex CLI, and Kiki session files quickly.
 * Only peeks head & tail metadata bytes during listing (never full-parses hundreds of large files).
 *
 * @param {{
 *   agent?: 'all' | 'claude' | 'codex' | 'kiki',
 *   dir?: string,
 *   file?: string,
 *   limit?: number,
 *   sort?: 'mtime' | 'size',
 *   homeDir?: string
 * }} [options]
 */
export async function discoverSessions(options = {}) {
  const agentFilter = options.agent && options.agent !== 'all' ? options.agent : null;
  const limit = Number(options.limit) > 0 ? Number(options.limit) : 40;
  const sortMode = options.sort === 'size' ? 'size' : 'mtime';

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

  // Stat first to sort and slice BEFORE peeking head/tail bytes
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

  statted.sort((a, b) => sortMode === 'size' ? (b.size - a.size) : (b.mtimeMs - a.mtimeMs));
  const top = statted.slice(0, limit);

  const sessions = [];
  for (const item of top) {
    try {
      const meta = await peekSession(item.filePath, item.knownAgent);
      if (agentFilter && meta.agent !== agentFilter) continue;
      sessions.push(meta);
    } catch {
      // Skip malformed/unreadable file
    }
  }

  return {
    totalDiscovered: statted.length,
    returned: sessions.length,
    sessions
  };
}
