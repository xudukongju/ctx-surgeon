import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import readline from 'node:readline';
import {
  writeTrimmedClaudeSession,
  buildClaudeForkPath,
  writeTrimmedCodexSession,
  buildCodexForkPath
} from '../adapters/index.mjs';
import { analyzeSession, simulateTrim, DEFAULT_GIANT_THRESHOLD } from './analyzer.mjs';
import { redactSecrets } from '../utils/redact.mjs';

/**
 * Verify every non-empty line in a JSONL file parses cleanly as JSON.
 * Streams line-by-line so 150MB+ outputs validate with minimal memory.
 *
 * @param {string} filePath
 * @returns {Promise<{ valid: boolean, lineCount: number, error?: string, errorLine?: number }>}
 */
export async function validateJsonlFile(filePath) {
  const input = fs.createReadStream(filePath, { encoding: 'utf8', highWaterMark: 256 * 1024 });
  const rl = readline.createInterface({ input, crlfDelay: Infinity });
  let lineCount = 0;

  try {
    for await (const line of rl) {
      if (!line || !line.trim()) continue;
      lineCount++;
      try {
        JSON.parse(line);
      } catch (err) {
        return {
          valid: false,
          lineCount,
          errorLine: lineCount,
          error: err instanceof Error ? err.message : String(err)
        };
      }
    }
  } finally {
    rl.close();
    input.destroy();
  }

  return { valid: true, lineCount };
}

/**
 * Resolve which event IDs to trim from explicit IDs and/or automatic rules (--gt, --dedupe-reads).
 *
 * @param {object} report
 * @param {{ ids?: string[], gt?: number, dedupeReads?: boolean }} options
 * @returns {Map<string, { toolName: string|null, origTokens: number, note: string }>}
 */
export function resolveTrimTargets(report, options = {}) {
  const chosenIds = new Set();

  if (Array.isArray(options.ids) && options.ids.length > 0) {
    for (const id of options.ids) chosenIds.add(id);
  } else {
    const gt = options.gt !== undefined ? Number(options.gt) : DEFAULT_GIANT_THRESHOLD;
    for (const ev of report.events) {
      if (ev.kind === 'tool_output' && ev.trimmable && ev.tokens > gt) {
        chosenIds.add(ev.id);
      }
    }
    if (options.dedupeReads) {
      for (const rep of report.bloat.repeatedFileReads) {
        for (const id of rep.redundantEventIds) chosenIds.add(id);
      }
    }
  }

  // Build map with sanitized short notes
  const repeatedNoteMap = new Map();
  for (const rep of report.bloat.repeatedFileReads) {
    for (const id of rep.redundantEventIds) {
      repeatedNoteMap.set(id, `redundant read of ${path.basename(rep.filePath)}`);
    }
  }

  const targetsById = new Map();
  for (const ev of report.events) {
    if (!chosenIds.has(ev.id) || !ev.trimmable) continue;
    const rawNote = repeatedNoteMap.get(ev.id) || (ev.filePathsRead[0] ? path.basename(ev.filePathsRead[0]) : '');
    targetsById.set(ev.id, {
      toolName: ev.toolName || ev.kind,
      origTokens: ev.tokens,
      note: redactSecrets(rawNote).slice(0, 80)
    });
  }

  return targetsById;
}

/**
 * Safely fork a clean trimmed copy of a Claude Code or Codex CLI session.
 * Never mutates the original file. Validates every output line as valid JSON before atomic move.
 *
 * @param {string} sourcePath
 * @param {{
 *   ids?: string[],
 *   gt?: number,
 *   dedupeReads?: boolean,
 *   outPath?: string,
 *   dryRun?: boolean,
 *   report?: object
 * }} [options]
 */
export async function forkCleanSession(sourcePath, options = {}) {
  const report = options.report || await analyzeSession(sourcePath, {
    giantThreshold: options.gt ?? DEFAULT_GIANT_THRESHOLD
  });

  if (!report.capabilities.forkTrim) {
    throw new Error(report.capabilities.trimDisabledReason || `Agent "${report.meta.agent}" does not support fork trim.`);
  }

  const targetsById = resolveTrimTargets(report, options);
  const simulation = simulateTrim(report, [...targetsById.keys()]);

  const forkPlan = report.meta.agent === 'codex'
    ? buildCodexForkPath(sourcePath)
    : buildClaudeForkPath(sourcePath);

  const destPath = options.outPath ? path.resolve(options.outPath) : forkPlan.destPath;
  const newSessionId = forkPlan.newSessionId;

  if (options.dryRun) {
    return {
      mode: 'fork',
      dryRun: true,
      agent: report.meta.agent,
      sourcePath,
      destPath,
      newSessionId,
      trimmedCount: targetsById.size,
      simulation
    };
  }

  await fs.promises.mkdir(path.dirname(destPath), { recursive: true });
  const tempPath = `${destPath}.tmp-${crypto.randomUUID().slice(0, 8)}`;

  try {
    const writeRes = report.meta.agent === 'codex'
      ? await writeTrimmedCodexSession({ sourcePath, destPath: tempPath, targetsById, newSessionId })
      : await writeTrimmedClaudeSession({ sourcePath, destPath: tempPath, targetsById, newSessionId });

    const validation = await validateJsonlFile(tempPath);
    if (!validation.valid) {
      throw new Error(`JSONL validation failed at line ${validation.errorLine}: ${validation.error}`);
    }

    await fs.promises.rename(tempPath, destPath);
    const outStat = await fs.promises.stat(destPath);

    return {
      mode: 'fork',
      dryRun: false,
      agent: report.meta.agent,
      sourcePath,
      destPath,
      newSessionId,
      trimmedCount: writeRes.trimmedCount,
      writtenLines: writeRes.writtenLines,
      outputBytes: outStat.size,
      validated: true,
      simulation
    };
  } catch (err) {
    await fs.promises.rm(tempPath, { force: true }).catch(() => {});
    throw err;
  }
}

/**
 * Surgically trim a session in-place after writing and verifying a `.bak` backup copy first.
 *
 * @param {string} sourcePath
 * @param {{
 *   ids?: string[],
 *   gt?: number,
 *   dedupeReads?: boolean,
 *   dryRun?: boolean,
 *   report?: object
 * }} [options]
 */
export async function trimInPlaceWithBackup(sourcePath, options = {}) {
  const report = options.report || await analyzeSession(sourcePath, {
    giantThreshold: options.gt ?? DEFAULT_GIANT_THRESHOLD
  });

  if (!report.capabilities.inPlaceTrim) {
    throw new Error(report.capabilities.trimDisabledReason || `Agent "${report.meta.agent}" does not support in-place trim.`);
  }

  const targetsById = resolveTrimTargets(report, options);
  const simulation = simulateTrim(report, [...targetsById.keys()]);
  const defaultBak = `${sourcePath}.bak`;
  const bakPath = fs.existsSync(defaultBak)
    ? `${sourcePath}.${Date.now()}.bak`
    : defaultBak;

  if (options.dryRun) {
    return {
      mode: 'in-place',
      dryRun: true,
      agent: report.meta.agent,
      sourcePath,
      destPath: sourcePath,
      backupPath: bakPath,
      trimmedCount: targetsById.size,
      simulation
    };
  }

  // Step 1: Mandatory verified .bak backup before any mutation
  const srcStat = await fs.promises.stat(sourcePath);
  await fs.promises.copyFile(sourcePath, bakPath);
  const bakStat = await fs.promises.stat(bakPath);
  if (bakStat.size !== srcStat.size) {
    throw new Error(`Backup verification failed: expected ${srcStat.size} bytes, got ${bakStat.size}`);
  }

  // Step 2: Stream trimmed version to temporary file, validate every JSON line, atomic swap
  const tempPath = `${sourcePath}.tmp-${crypto.randomUUID().slice(0, 8)}`;
  try {
    const writeRes = report.meta.agent === 'codex'
      ? await writeTrimmedCodexSession({ sourcePath: bakPath, destPath: tempPath, targetsById, newSessionId: null })
      : await writeTrimmedClaudeSession({ sourcePath: bakPath, destPath: tempPath, targetsById, newSessionId: null });

    const validation = await validateJsonlFile(tempPath);
    if (!validation.valid) {
      throw new Error(`JSONL validation failed at line ${validation.errorLine}: ${validation.error}`);
    }

    await fs.promises.rename(tempPath, sourcePath);
    const outStat = await fs.promises.stat(sourcePath);

    return {
      mode: 'in-place',
      dryRun: false,
      agent: report.meta.agent,
      sourcePath,
      destPath: sourcePath,
      backupPath: bakPath,
      trimmedCount: writeRes.trimmedCount,
      writtenLines: writeRes.writtenLines,
      outputBytes: outStat.size,
      validated: true,
      simulation
    };
  } catch (err) {
    await fs.promises.rm(tempPath, { force: true }).catch(() => {});
    throw err;
  }
}

/**
 * Create a permanent, checksummed local archive snapshot (prevents automatic 30-day pruning).
 * Works across all agents including Kiki.
 *
 * @param {string} sourcePath
 * @param {{ archiveDir?: string, report?: object }} [options]
 */
export async function archiveSnapshot(sourcePath, options = {}) {
  const report = options.report || await analyzeSession(sourcePath);
  const baseDir = options.archiveDir
    ? path.resolve(options.archiveDir)
    : path.join(os.homedir(), '.ctx-surgeon', 'archives');

  const dateFolder = new Date().toISOString().slice(0, 10);
  const targetDir = path.join(baseDir, report.meta.agent, dateFolder);
  await fs.promises.mkdir(targetDir, { recursive: true });

  const safeSession = String(report.meta.sessionId || path.basename(sourcePath, '.jsonl'))
    .replace(/[^A-Za-z0-9._-]/g, '_')
    .slice(0, 80);
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const archiveFileName = `${safeSession}-${stamp}.jsonl`;
  const archivePath = path.join(targetDir, archiveFileName);
  const manifestPath = `${archivePath}.meta.json`;

  await fs.promises.copyFile(sourcePath, archivePath);

  // Stream SHA-256 hash so large files never blow memory
  const sha256 = await hashFileSha256(archivePath);
  const stat = await fs.promises.stat(archivePath);

  const manifest = {
    archivedAt: new Date().toISOString(),
    agent: report.meta.agent,
    sessionId: report.meta.sessionId,
    model: report.meta.model,
    originalBytes: stat.size,
    sha256,
    totals: report.totals,
    bloatSummary: {
      giantToolOutputs: report.bloat.giantToolOutputs.length,
      repeatedFileReads: report.bloat.repeatedFileReads.length,
      cliffs: report.bloat.cliffs.length
    }
  };

  await fs.promises.writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');

  return {
    agent: report.meta.agent,
    sourcePath,
    archivePath,
    manifestPath,
    bytes: stat.size,
    sha256
  };
}

/**
 * @param {string} filePath
 * @returns {Promise<string>}
 */
function hashFileSha256(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}
