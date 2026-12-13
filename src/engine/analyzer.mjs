import { parseSession } from '../adapters/index.mjs';
import { findSiblingSubagentFiles } from '../discovery.mjs';
import { analyzeCacheCliffs } from './cache.mjs';
import { analyzeSubagentTree } from './subagent-tree.mjs';

export const DEFAULT_GIANT_THRESHOLD = 5000;
export const DEFAULT_REPEATED_READ_MIN = 3;
export const TRIM_STUB_TOKENS = 25;

/**
 * Analyze a ParsedSession (or file path) into a structured X-Ray diagnostic report.
 *
 * @param {string | object} input - File path or pre-parsed session object
 * @param {{ giantThreshold?: number, repeatedReadMin?: number, agent?: 'claude'|'codex'|'kiki' }} [options]
 */
export async function analyzeSession(input, options = {}) {
  const t0 = performance.now();
  const giantThreshold = Number(options.giantThreshold) > 0 ? Number(options.giantThreshold) : DEFAULT_GIANT_THRESHOLD;
  const repeatedReadMin = Number(options.repeatedReadMin) >= 2 ? Number(options.repeatedReadMin) : DEFAULT_REPEATED_READ_MIN;

  const session = typeof input === 'string'
    ? await parseSession(input, options.agent)
    : input;

  const breakdown = {
    user: { tokens: 0, count: 0 },
    assistant: { tokens: 0, count: 0 },
    tool_output: { tokens: 0, count: 0 },
    tool_call: { tokens: 0, count: 0 },
    thinking: { tokens: 0, count: 0 },
    system: { tokens: 0, count: 0 }
  };

  let totalTokens = 0;

  for (const ev of session.events) {
    const bucket = ev.kind === 'compaction' ? 'system' : (breakdown[ev.kind] ? ev.kind : 'system');
    breakdown[bucket].tokens += ev.tokens;
    breakdown[bucket].count += 1;
    totalTokens += ev.tokens;
  }

  // 1. Detector: Giant Tool Outputs (> threshold tokens)
  const giantToolOutputs = [];
  const giantIdSet = new Set();

  for (const ev of session.events) {
    if (ev.kind === 'tool_output' && !ev.trimmed && ev.tokens > giantThreshold) {
      const estimatedSavings = Math.max(0, ev.tokens - TRIM_STUB_TOKENS);
      giantIdSet.add(ev.id);
      giantToolOutputs.push({
        id: ev.id,
        eventIndex: ev.index,
        lineNumber: ev.lineNumber,
        toolName: ev.toolName || 'tool_output',
        tokens: ev.tokens,
        bytes: ev.bytes,
        estimatedSavings,
        trimmable: ev.trimmable,
        filePaths: ev.filePathsRead,
        timestamp: ev.timestamp,
        preview: ev.preview
      });
    }
  }
  giantToolOutputs.sort((a, b) => b.tokens - a.tokens);

  // 2. Detector: Repeated File Reads (same file read >= 3 times)
  /** @type {Map<string, Array<object>>} */
  const readsByFile = new Map();
  for (const ev of session.events) {
    if (ev.kind !== 'tool_output' || ev.trimmed) continue;
    if (!Array.isArray(ev.filePathsRead) || ev.filePathsRead.length === 0) continue;
    for (const fp of ev.filePathsRead) {
      if (!readsByFile.has(fp)) readsByFile.set(fp, []);
      readsByFile.get(fp).push(ev);
    }
  }

  const repeatedFileReads = [];
  const repeatedIdSet = new Set();

  for (const [filePath, occurrences] of readsByFile.entries()) {
    if (occurrences.length < repeatedReadMin) continue;
    // Keep the most recent read; earlier reads are redundant bloat
    const redundant = occurrences.slice(0, -1);
    const totalFileTokens = occurrences.reduce((acc, e) => acc + e.tokens, 0);
    const wastedTokens = redundant.reduce((acc, e) => acc + Math.max(0, e.tokens - TRIM_STUB_TOKENS), 0);
    for (const r of redundant) repeatedIdSet.add(r.id);

    repeatedFileReads.push({
      filePath,
      readCount: occurrences.length,
      totalTokens: totalFileTokens,
      wastedTokens,
      keepEventId: occurrences[occurrences.length - 1].id,
      redundantEventIds: redundant.map((e) => e.id),
      occurrences: occurrences.map((e, idx) => ({
        id: e.id,
        eventIndex: e.index,
        lineNumber: e.lineNumber,
        tokens: e.tokens,
        toolName: e.toolName,
        isLatest: idx === occurrences.length - 1
      }))
    });
  }
  repeatedFileReads.sort((a, b) => b.wastedTokens - a.wastedTokens);

  // 3. Detector: Compaction / Context Cliffs (explicit compactions + single-step surge spikes)
  const cliffs = [];
  for (const c of session.compactions || []) {
    cliffs.push({
      id: c.id,
      eventIndex: c.eventIndex,
      lineNumber: c.lineNumber,
      timestamp: c.timestamp,
      kind: c.kind,
      tokensBefore: c.tokensBefore,
      tokensAfter: c.tokensAfter,
      summaryPreview: c.summaryPreview
    });
  }

  const spikeFloor = Math.max(giantThreshold * 2, Math.round(totalTokens * 0.1));
  for (const ev of session.events) {
    if (ev.kind === 'compaction') continue;
    if (ev.tokens >= spikeFloor && ev.tokens >= 8000) {
      cliffs.push({
        id: `S-${ev.id}`,
        eventIndex: ev.index,
        lineNumber: ev.lineNumber,
        timestamp: ev.timestamp,
        kind: 'token_spike',
        tokensBefore: null,
        tokensAfter: ev.tokens,
        summaryPreview: `Single-step spike: ${ev.toolName || ev.kind} (+${ev.tokens}t)`
      });
    }
  }
  cliffs.sort((a, b) => a.eventIndex - b.eventIndex);

  // Tag events with bloat flags for UI & timeline
  const annotatedEvents = session.events.map((ev) => ({
    ...ev,
    flags: [
      ...(giantIdSet.has(ev.id) ? ['giant_tool_output'] : []),
      ...(repeatedIdSet.has(ev.id) ? ['repeated_read'] : []),
      ...(ev.kind === 'compaction' ? ['compaction_cliff'] : [])
    ]
  }));

  // Compute bloat volume (diagnostic) and fork-trimmable recommended targets
  const allBloatIds = [...new Set([...giantIdSet, ...repeatedIdSet])];
  const eventById = new Map(session.events.map((e) => [e.id, e]));

  const detectedBloatTokens = allBloatIds.reduce((sum, id) => {
    const ev = eventById.get(id);
    return sum + (ev ? Math.max(0, ev.tokens - TRIM_STUB_TOKENS) : 0);
  }, 0);

  const recommendedTrimIds = allBloatIds.filter((id) => {
    const ev = eventById.get(id);
    return Boolean(ev && ev.trimmable);
  });

  const maxRecoverableTokens = recommendedTrimIds.reduce((sum, id) => {
    const ev = eventById.get(id);
    return sum + (ev ? Math.max(0, ev.tokens - TRIM_STUB_TOKENS) : 0);
  }, 0);

  const timeline = buildFlameTimeline(annotatedEvents, totalTokens);
  const cacheAutopsy = analyzeCacheCliffs(session);

  let subagentSources = [];
  if (options.includeSubagentTree !== false) {
    if (Array.isArray(options.subagentSessions) && options.subagentSessions.length > 0) {
      subagentSources = options.subagentSessions;
    } else if (Array.isArray(session.subagentSessions) && session.subagentSessions.length > 0) {
      subagentSources = session.subagentSessions;
    } else if (Array.isArray(options.subagentFiles) && options.subagentFiles.length > 0) {
      subagentSources = options.subagentFiles;
    } else if (typeof input === 'string' && (session.agent === 'claude' || session.agent === 'kiki') && !session.isSidechain) {
      subagentSources = await findSiblingSubagentFiles(input, session.sessionId);
    }
  }

  const subagentTree = await analyzeSubagentTree(session, subagentSources, {
    parentCacheAutopsy: cacheAutopsy,
    ...(options.subagentTreeOptions || {})
  });

  const parseMs = Math.round(performance.now() - t0);

  return {
    meta: {
      agent: session.agent,
      filePath: session.filePath,
      sessionId: session.sessionId,
      cwd: session.cwd,
      model: session.model,
      startedAt: session.startedAt,
      endedAt: session.endedAt,
      fileSize: session.fileSize,
      contextWindow: session.contextWindow,
      isSidechain: Boolean(session.isSidechain),
      agentId: session.agentId ?? null,
      parentSessionId: session.parentSessionId ?? null,
      totalLines: session.totalLines,
      invalidLines: session.invalidLines,
      eventCount: session.events.length,
      parseMs
    },
    capabilities: session.capabilities,
    reportedUsage: session.reportedUsage,
    cacheAutopsy,
    subagentTree,
    thresholds: {
      giantToolOutput: giantThreshold,
      repeatedReadMin
    },
    totals: {
      tokens: totalTokens,
      trimmableTokens: session.events.reduce((acc, e) => acc + (e.trimmable ? Math.max(0, e.tokens - TRIM_STUB_TOKENS) : 0), 0),
      bloatTokens: detectedBloatTokens,
      bloatPct: totalTokens > 0 ? Number(((detectedBloatTokens / totalTokens) * 100).toFixed(1)) : 0,
      recommendedSavings: maxRecoverableTokens,
      recommendedSavingsPct: totalTokens > 0 ? Number(((maxRecoverableTokens / totalTokens) * 100).toFixed(1)) : 0,
      toolOutputSharePct: totalTokens > 0 ? Number(((breakdown.tool_output.tokens / totalTokens) * 100).toFixed(1)) : 0
    },
    breakdown,
    bloat: {
      giantToolOutputs,
      repeatedFileReads,
      cliffs
    },
    recommendedTrimIds,
    modifiedFiles: session.modifiedFiles || [],
    timeline,
    events: annotatedEvents
  };
}

/**
 * Build a bounded timeline representation for the Context X-Ray stacked flame bar.
 * Preserves every giant tool output, repeated read, and compaction cliff as an explicit segment.
 *
 * @param {Array<object>} events
 * @param {number} totalTokens
 */
function buildFlameTimeline(events, totalTokens) {
  if (events.length === 0) return [];
  const safeTotal = Math.max(1, totalTokens);

  // If reasonably sized, return 1:1 segments for exact click navigation
  if (events.length <= 360) {
    return events.map((ev) => ({
      id: ev.id,
      eventIndex: ev.index,
      lineNumber: ev.lineNumber,
      kind: ev.kind,
      toolName: ev.toolName,
      tokens: ev.tokens,
      sharePct: Number(((ev.tokens / safeTotal) * 100).toFixed(2)),
      flags: ev.flags,
      preview: ev.preview
    }));
  }

  // Otherwise bucket consecutive non-flagged small events while preserving all flagged/large events intact
  const segments = [];
  let bucket = null;

  const flushBucket = () => {
    if (!bucket) return;
    segments.push({
      id: bucket.firstId,
      eventIndex: bucket.firstIndex,
      lineNumber: bucket.firstLine,
      kind: bucket.dominantKind,
      toolName: `${bucket.count} events`,
      tokens: bucket.tokens,
      sharePct: Number(((bucket.tokens / safeTotal) * 100).toFixed(2)),
      flags: [],
      preview: `${bucket.count} normal events (${bucket.dominantKind})`
    });
    bucket = null;
  };

  const significantFloor = Math.max(1200, Math.round(safeTotal / 220));
  for (const ev of events) {
    const keepSolo = ev.flags.length > 0 || ev.kind === 'compaction' || ev.tokens >= significantFloor;
    if (keepSolo) {
      flushBucket();
      segments.push({
        id: ev.id,
        eventIndex: ev.index,
        lineNumber: ev.lineNumber,
        kind: ev.kind,
        toolName: ev.toolName,
        tokens: ev.tokens,
        sharePct: Number(((ev.tokens / safeTotal) * 100).toFixed(2)),
        flags: ev.flags,
        preview: ev.preview
      });
    } else {
      if (!bucket) {
        bucket = {
          firstId: ev.id,
          firstIndex: ev.index,
          firstLine: ev.lineNumber,
          dominantKind: ev.kind,
          maxKindTokens: ev.tokens,
          tokens: ev.tokens,
          count: 1
        };
      } else {
        bucket.tokens += ev.tokens;
        bucket.count += 1;
        if (ev.tokens > bucket.maxKindTokens) {
          bucket.maxKindTokens = ev.tokens;
          bucket.dominantKind = ev.kind;
        }
      }
      if (bucket.count >= Math.ceil(events.length / 260)) {
        flushBucket();
      }
    }
  }
  flushBucket();
  return segments;
}

/**
 * Compute real-time Before / After trim budget simulation for a set of selected event IDs.
 *
 * @param {object} report - Output of analyzeSession
 * @param {string[] | Set<string>} selectedIds
 */
export function simulateTrim(report, selectedIds) {
  const idSet = selectedIds instanceof Set ? selectedIds : new Set(selectedIds || []);
  const beforeTokens = report.totals.tokens;
  let savedTokens = 0;
  let selectedCount = 0;

  const afterBreakdown = {};
  for (const [k, v] of Object.entries(report.breakdown)) {
    afterBreakdown[k] = { tokens: v.tokens, count: v.count };
  }

  const targets = [];

  for (const ev of report.events) {
    if (!idSet.has(ev.id)) continue;
    if (!ev.trimmable && report.capabilities.forkTrim) continue;
    const saved = Math.max(0, ev.tokens - TRIM_STUB_TOKENS);
    savedTokens += saved;
    selectedCount += 1;
    const bucket = ev.kind === 'compaction' ? 'system' : (afterBreakdown[ev.kind] ? ev.kind : 'system');
    afterBreakdown[bucket].tokens = Math.max(0, afterBreakdown[bucket].tokens - saved);
    targets.push({
      id: ev.id,
      lineNumber: ev.lineNumber,
      kind: ev.kind,
      toolName: ev.toolName,
      origTokens: ev.tokens,
      savedTokens: saved,
      filePathsRead: ev.filePathsRead
    });
  }

  const afterTokens = Math.max(0, beforeTokens - savedTokens);
  const savedPct = beforeTokens > 0 ? Number(((savedTokens / beforeTokens) * 100).toFixed(1)) : 0;

  return {
    beforeTokens,
    afterTokens,
    savedTokens,
    savedPct,
    selectedCount,
    afterBreakdown,
    targets
  };
}
