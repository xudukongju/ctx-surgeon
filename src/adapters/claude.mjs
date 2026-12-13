import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import crypto from 'node:crypto';
import { estimateTokens, estimateValueTokens, buildTrimStub } from '../utils/tokens.mjs';
import { makeSafePreview, redactSecrets } from '../utils/redact.mjs';
import { extractToolFilePaths, extractTextFromContent, peekHeadAndTail, streamLines } from '../utils/files.mjs';

export const CLAUDE_CAPABILITIES = Object.freeze({
  forkTrim: true,
  inPlaceTrim: true,
  handoff: true,
  archive: true
});

/**
 * Infer subagent relationship from Claude Code's canonical path layout:
 * `<project>/<parentSessionId>/subagents/agent-<agentId>.jsonl`
 * @param {string} filePath
 */
export function inferClaudeSubagentFromPath(filePath) {
  if (!filePath || typeof filePath !== 'string') {
    return { isSidechain: false, agentId: null, parentSessionId: null };
  }
  const normalized = filePath.replace(/\\/g, '/');
  const m = normalized.match(/(?:^|\/)([^/]+)\/subagents\/(?:agent-)?([^/]+)\.jsonl$/i);
  if (!m) {
    return { isSidechain: false, agentId: null, parentSessionId: null };
  }
  return {
    isSidechain: true,
    parentSessionId: m[1] || null,
    agentId: m[2] || null
  };
}

/**
 * Explicit 1M context window markers in model identifiers.
 * Matches `[1m]`, standalone `1m` (not hyphen-bound like `gemini-4-1m`),
 * explicit `1m-context` / `1m_context` / `1m context`, or `1000k`.
 */
export const MODEL_1M_WINDOW_RE = /\[1m\]|(?<![\w-])1m(?![\w-])|1m[-_ ]?context|(?<![\d])1000k\b/i;

/**
 * Resolve effective Claude context window size dynamically from observed model IDs
 * (e.g. `[1m]`, `1m-context`, `1000k`) or observed single-turn total input tokens (>200k).
 * @param {Iterable<string>} observedModels
 * @param {number} maxObservedInput
 * @returns {number}
 */
export function resolveClaudeContextWindow(observedModels, maxObservedInput = 0) {
  if (Number(maxObservedInput) > 200_000) return 1_000_000;
  if (observedModels) {
    for (const m of observedModels) {
      if (typeof m === 'string' && MODEL_1M_WINDOW_RE.test(m)) {
        return 1_000_000;
      }
    }
  }
  return 200_000;
}

function parseNonNegIntOrNull(val) {
  if (val === null || val === undefined) return null;
  const num = Number(val);
  if (!Number.isFinite(num)) return null;
  return Math.max(0, Math.round(num));
}

/**
 * Fast metadata peek from head + tail bytes only (never full-scans large files).
 * @param {string} filePath
 */
export async function peekClaudeSession(filePath) {
  const { size, mtimeMs, headLines, tailLines } = await peekHeadAndTail(filePath);
  const pathSub = inferClaudeSubagentFromPath(filePath);
  let sessionId = null;
  let cwd = null;
  let model = null;
  let startedAt = null;
  let endedAt = null;
  let title = '';
  let isSidechain = pathSub.isSidechain;
  let agentId = pathSub.agentId;
  let parentSessionId = pathSub.parentSessionId;

  for (const line of headLines) {
    try {
      const obj = JSON.parse(line);
      if (!sessionId && obj.sessionId) sessionId = obj.sessionId;
      if (!cwd && obj.cwd) cwd = obj.cwd;
      if (!startedAt && obj.timestamp) startedAt = obj.timestamp;
      if (!model && obj.message?.model) model = obj.message.model;
      if (obj.isSidechain === true) isSidechain = true;
      if (!agentId && (obj.agentId || obj.agent_id)) agentId = String(obj.agentId || obj.agent_id);
      if (!parentSessionId && (obj.parentSessionId || obj.parent_session_id)) {
        parentSessionId = String(obj.parentSessionId || obj.parent_session_id);
      }
      if (!title && obj.type === 'user' && obj.message?.content) {
        const text = extractTextFromContent(obj.message.content);
        if (text && !text.startsWith('[ctx-surgeon trimmed:')) {
          title = makeSafePreview(text, 96);
        }
      }
    } catch {
      // Ignore partial/malformed head line
    }
  }

  for (let i = tailLines.length - 1; i >= 0; i--) {
    try {
      const obj = JSON.parse(tailLines[i]);
      if (!endedAt && obj.timestamp) endedAt = obj.timestamp;
      if (!model && obj.message?.model) model = obj.message.model;
      if (!sessionId && obj.sessionId) sessionId = obj.sessionId;
      if (obj.isSidechain === true) isSidechain = true;
      if (!agentId && (obj.agentId || obj.agent_id)) agentId = String(obj.agentId || obj.agent_id);
      if (!parentSessionId && (obj.parentSessionId || obj.parent_session_id)) {
        parentSessionId = String(obj.parentSessionId || obj.parent_session_id);
      }
      if (endedAt && model) break;
    } catch {
      // Ignore partial tail line
    }
  }

  // If a sidechain record shares sessionId with its parent folder/session, preserve parentSessionId
  if (isSidechain && !parentSessionId && sessionId && pathSub.parentSessionId) {
    parentSessionId = pathSub.parentSessionId;
  }

  return {
    agent: 'claude',
    filePath,
    fileName: path.basename(filePath),
    fileSize: size,
    mtimeMs,
    sessionId: sessionId || path.basename(filePath, '.jsonl'),
    cwd,
    model,
    startedAt,
    endedAt: endedAt || new Date(mtimeMs).toISOString(),
    title: title || path.basename(filePath, '.jsonl'),
    isSidechain,
    agentId,
    parentSessionId,
    capabilities: { ...CLAUDE_CAPABILITIES }
  };
}

/**
 * Stream-parse a Claude Code JSONL session into the unified session model.
 * @param {string} filePath
 */
export async function parseClaudeSession(filePath) {
  const stat = await fs.promises.stat(filePath);
  const pathSub = inferClaudeSubagentFromPath(filePath);
  const events = [];
  const compactions = [];
  const usageTurns = [];
  const usageTurnByMsgId = new Map();
  const observedModels = new Set();
  const modifiedFiles = new Set();
  const toolCallMeta = new Map(); // tool_use_id -> { toolName, readPaths, writePaths }

  let sessionId = null;
  let cwd = null;
  let model = null;
  let currentModel = null;
  let startedAt = null;
  let endedAt = null;
  let pendingCompaction = false;
  let isSidechain = pathSub.isSidechain;
  let agentId = pathSub.agentId;
  let parentSessionId = pathSub.parentSessionId;

  const { totalLines, invalidLines } = await streamLines(filePath, (line, lineNumber, byteLength) => {
    const obj = JSON.parse(line);
    if (!sessionId && obj.sessionId) sessionId = obj.sessionId;
    if (!cwd && obj.cwd) cwd = obj.cwd;
    if (obj.isSidechain === true) isSidechain = true;
    if (!agentId && (obj.agentId || obj.agent_id)) agentId = String(obj.agentId || obj.agent_id);
    if (!parentSessionId && (obj.parentSessionId || obj.parent_session_id)) {
      parentSessionId = String(obj.parentSessionId || obj.parent_session_id);
    }
    if (obj.timestamp) {
      if (!startedAt) startedAt = obj.timestamp;
      endedAt = obj.timestamp;
    }

    const type = obj.type;

    if (type === 'summary') {
      const text = typeof obj.summary === 'string' ? obj.summary : extractTextFromContent(obj.summary);
      const tokens = estimateTokens(text);
      const idx = events.length;
      events.push({
        id: `L${lineNumber}`,
        index: idx,
        lineNumber,
        blockIndex: null,
        kind: 'compaction',
        role: 'system',
        toolName: 'summary',
        callId: null,
        timestamp: obj.timestamp || null,
        tokens,
        bytes: byteLength,
        trimmable: false,
        trimmed: false,
        filePathsRead: [],
        filePathsWritten: [],
        preview: makeSafePreview(text, 220),
        handoffText: redactSecrets(text).slice(0, 1400),
        uuid: obj.uuid || null,
        parentUuid: obj.parentUuid || null
      });
      compactions.push({
        id: `C${compactions.length + 1}`,
        eventIndex: idx,
        lineNumber,
        timestamp: obj.timestamp || null,
        kind: 'summary',
        tokensBefore: null,
        tokensAfter: tokens,
        summaryPreview: makeSafePreview(text, 200)
      });
      pendingCompaction = true;
      return;
    }

    if (type === 'system') {
      const text = typeof obj.content === 'string' ? obj.content : extractTextFromContent(obj.message?.content ?? obj.content);
      const tokens = estimateTokens(text);
      const isCompactBoundary = obj.subtype === 'compact_boundary' || Boolean(obj.compactMetadata);
      const idx = events.length;
      events.push({
        id: `L${lineNumber}`,
        index: idx,
        lineNumber,
        blockIndex: null,
        kind: isCompactBoundary ? 'compaction' : 'system',
        role: 'system',
        toolName: obj.subtype || null,
        callId: null,
        timestamp: obj.timestamp || null,
        tokens,
        bytes: byteLength,
        trimmable: !isCompactBoundary && tokens > 400,
        trimmed: text.startsWith('[ctx-surgeon trimmed:'),
        filePathsRead: [],
        filePathsWritten: [],
        preview: makeSafePreview(text || obj.subtype || 'system event', 220),
        uuid: obj.uuid || null,
        parentUuid: obj.parentUuid || null
      });
      if (isCompactBoundary) {
        compactions.push({
          id: `C${compactions.length + 1}`,
          eventIndex: idx,
          lineNumber,
          timestamp: obj.timestamp || null,
          kind: 'compaction_boundary',
          tokensBefore: obj.compactMetadata?.preTokens ?? null,
          tokensAfter: null,
          summaryPreview: makeSafePreview(text || `compact_boundary (${obj.compactMetadata?.trigger || 'auto'})`, 200)
        });
        pendingCompaction = true;
      }
      return;
    }

    if (type !== 'user' && type !== 'assistant') {
      return;
    }

    const msg = obj.message || {};
    if (msg.model) {
      if (!model) model = msg.model;
      currentModel = msg.model;
      observedModels.add(msg.model);
    }

    const content = msg.content;
    const msgHasThinking = Array.isArray(content) && content.some((b) => b && typeof b === 'object' && b.type === 'thinking');

    if (msg.usage && typeof msg.usage === 'object') {
      const u = msg.usage;
      const inp = Math.max(0, Number(u.input_tokens) || 0);
      const out = Math.max(0, Number(u.output_tokens) || 0);
      const cacheRead = Math.max(0, Number(u.cache_read_input_tokens) || 0);
      const cc = u.cache_creation && typeof u.cache_creation === 'object' ? u.cache_creation : null;
      const ephemeral5m = cc ? parseNonNegIntOrNull(cc.ephemeral_5m_input_tokens) : null;
      const ephemeral1h = cc ? parseNonNegIntOrNull(cc.ephemeral_1h_input_tokens) : null;
      const rawCacheWrite = Math.max(0, Number(u.cache_creation_input_tokens) || 0);
      const ephemeralSum = (ephemeral5m ?? 0) + (ephemeral1h ?? 0);
      const cacheWrite = rawCacheWrite > 0 ? rawCacheWrite : ephemeralSum;
      const serviceTier = typeof u.service_tier === 'string' && u.service_tier.trim() ? u.service_tier.trim() : null;
      const speed = typeof u.speed === 'string' && u.speed.trim() ? u.speed.trim() : null;
      const totalInput = inp + cacheRead + cacheWrite;

      if (totalInput > 0 || out > 0) {
        const msgId = typeof msg.id === 'string' && msg.id.length > 0 ? msg.id : null;
        if (msgId && usageTurnByMsgId.has(msgId)) {
          const prevTurn = usageTurns[usageTurnByMsgId.get(msgId)];
          prevTurn.uncachedInput = Math.max(prevTurn.uncachedInput, inp);
          prevTurn.cacheRead = Math.max(prevTurn.cacheRead, cacheRead);
          prevTurn.cacheCreation = Math.max(prevTurn.cacheCreation, cacheWrite);
          prevTurn.output = Math.max(prevTurn.output, out);
          if (ephemeral5m !== null) {
            prevTurn.ephemeral5mInputTokens = Math.max(prevTurn.ephemeral5mInputTokens ?? 0, ephemeral5m);
          }
          if (ephemeral1h !== null) {
            prevTurn.ephemeral1hInputTokens = Math.max(prevTurn.ephemeral1hInputTokens ?? 0, ephemeral1h);
          }
          const mergedEphemeralSum = (prevTurn.ephemeral5mInputTokens ?? 0) + (prevTurn.ephemeral1hInputTokens ?? 0);
          if (mergedEphemeralSum > prevTurn.cacheCreation) {
            prevTurn.cacheCreation = mergedEphemeralSum;
          }
          if (serviceTier) prevTurn.serviceTier = serviceTier;
          if (speed) prevTurn.speed = speed;
          prevTurn.totalInput = prevTurn.uncachedInput + prevTurn.cacheRead + prevTurn.cacheCreation;
          prevTurn.hasThinking = prevTurn.hasThinking || msgHasThinking;
          if (obj.timestamp) prevTurn.timestamp = obj.timestamp;
          if (currentModel) prevTurn.model = currentModel;
        } else {
          const turn = {
            turnIndex: usageTurns.length + 1,
            lineNumber,
            timestamp: obj.timestamp || null,
            model: msg.model || currentModel || model || null,
            uncachedInput: inp,
            cacheRead,
            cacheCreation: cacheWrite,
            ephemeral5mInputTokens: ephemeral5m,
            ephemeral1hInputTokens: ephemeral1h,
            serviceTier,
            speed,
            output: out,
            totalInput,
            hadCompactionBefore: pendingCompaction,
            hasThinking: msgHasThinking,
            source: 'claude.usage'
          };
          if (msgId) usageTurnByMsgId.set(msgId, usageTurns.length);
          usageTurns.push(turn);
          pendingCompaction = false;
        }
      }
    }
    if (typeof content === 'string') {
      const tokens = estimateTokens(content);
      const trimmed = content.trimStart().startsWith('[ctx-surgeon trimmed:');
      events.push({
        id: `L${lineNumber}`,
        index: events.length,
        lineNumber,
        blockIndex: null,
        kind: type === 'user' ? 'user' : 'assistant',
        role: msg.role || type,
        toolName: null,
        callId: null,
        timestamp: obj.timestamp || null,
        tokens,
        bytes: Buffer.byteLength(content, 'utf8'),
        trimmable: !trimmed && tokens > 200,
        trimmed,
        filePathsRead: [],
        filePathsWritten: [],
        preview: makeSafePreview(content, 220),
        handoffText: redactSecrets(content).slice(0, 1200),
        uuid: obj.uuid || null,
        parentUuid: obj.parentUuid || null
      });
      return;
    }

    if (!Array.isArray(content)) return;

    for (let bIdx = 0; bIdx < content.length; bIdx++) {
      const blk = content[bIdx];
      if (!blk || typeof blk !== 'object') continue;
      const blockId = `L${lineNumber}:B${bIdx}`;
      const bType = blk.type;

      if (bType === 'text') {
        const text = typeof blk.text === 'string' ? blk.text : '';
        const tokens = estimateTokens(text);
        const trimmed = text.trimStart().startsWith('[ctx-surgeon trimmed:');
        events.push({
          id: blockId,
          index: events.length,
          lineNumber,
          blockIndex: bIdx,
          kind: type === 'user' ? 'user' : 'assistant',
          role: msg.role || type,
          toolName: null,
          callId: null,
          timestamp: obj.timestamp || null,
          tokens,
          bytes: Buffer.byteLength(text, 'utf8'),
          trimmable: !trimmed && tokens > 200,
          trimmed,
          filePathsRead: [],
          filePathsWritten: [],
          preview: makeSafePreview(text, 220),
          handoffText: redactSecrets(text).slice(0, 1200),
          uuid: obj.uuid || null,
          parentUuid: obj.parentUuid || null
        });
      } else if (bType === 'thinking') {
        const text = typeof blk.thinking === 'string' ? blk.thinking : '';
        const tokens = estimateTokens(text);
        const trimmed = text.trimStart().startsWith('[ctx-surgeon trimmed:');
        events.push({
          id: blockId,
          index: events.length,
          lineNumber,
          blockIndex: bIdx,
          kind: 'thinking',
          role: 'assistant',
          toolName: null,
          callId: null,
          timestamp: obj.timestamp || null,
          tokens,
          bytes: Buffer.byteLength(text, 'utf8'),
          trimmable: !trimmed && tokens > 400,
          trimmed,
          filePathsRead: [],
          filePathsWritten: [],
          preview: makeSafePreview(text, 200),
          uuid: obj.uuid || null,
          parentUuid: obj.parentUuid || null
        });
      } else if (bType === 'tool_use') {
        const toolName = blk.name || 'tool';
        const { readPaths, writePaths } = extractToolFilePaths(toolName, blk.input);
        for (const wp of writePaths) modifiedFiles.add(wp);
        if (blk.id) {
          toolCallMeta.set(blk.id, { toolName, readPaths, writePaths });
        }
        const argTokens = estimateValueTokens(blk.input);
        events.push({
          id: blockId,
          index: events.length,
          lineNumber,
          blockIndex: bIdx,
          kind: 'tool_call',
          role: 'assistant',
          toolName,
          callId: blk.id || null,
          timestamp: obj.timestamp || null,
          tokens: argTokens,
          bytes: typeof blk.input === 'string' ? blk.input.length : JSON.stringify(blk.input ?? {}).length,
          trimmable: false,
          trimmed: false,
          filePathsRead: readPaths,
          filePathsWritten: writePaths,
          preview: makeSafePreview(`${toolName}(${typeof blk.input === 'string' ? blk.input : JSON.stringify(blk.input ?? {})})`, 220),
          uuid: obj.uuid || null,
          parentUuid: obj.parentUuid || null
        });
      } else if (bType === 'tool_result') {
        const meta = blk.tool_use_id ? toolCallMeta.get(blk.tool_use_id) : null;
        const toolName = meta?.toolName || 'tool_result';
        const text = extractTextFromContent(blk.content);
        const tokens = estimateTokens(text);
        const trimmed = text.trimStart().startsWith('[ctx-surgeon trimmed:');
        events.push({
          id: blockId,
          index: events.length,
          lineNumber,
          blockIndex: bIdx,
          kind: 'tool_output',
          role: 'tool',
          toolName,
          callId: blk.tool_use_id || null,
          timestamp: obj.timestamp || null,
          tokens,
          bytes: Buffer.byteLength(text, 'utf8'),
          trimmable: !trimmed && tokens > 60,
          trimmed,
          filePathsRead: meta?.readPaths || [],
          filePathsWritten: [],
          preview: makeSafePreview(text, 220),
          uuid: obj.uuid || null,
          parentUuid: obj.parentUuid || null
        });
      }
    }
  });

  // Aggregate reportedUsage strictly from deduplicated usageTurns so streaming chunks
  // sharing the same msg.id are never double-counted.
  const reportedUsage = {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
    lastContextTokens: 0,
    samples: usageTurns.length
  };
  let maxObservedInput = 0;
  for (const t of usageTurns) {
    reportedUsage.inputTokens += t.uncachedInput;
    reportedUsage.outputTokens += t.output;
    reportedUsage.cacheReadTokens += t.cacheRead;
    reportedUsage.cacheWriteTokens += t.cacheCreation;
    reportedUsage.lastContextTokens = t.totalInput;
    if (t.totalInput > maxObservedInput) maxObservedInput = t.totalInput;
  }

  const contextWindow = resolveClaudeContextWindow(observedModels, maxObservedInput);

  return {
    agent: 'claude',
    filePath,
    fileSize: stat.size,
    sessionId: sessionId || path.basename(filePath, '.jsonl'),
    cwd,
    model,
    startedAt,
    endedAt: endedAt || new Date(stat.mtimeMs).toISOString(),
    contextWindow,
    isSidechain,
    agentId,
    parentSessionId,
    totalLines,
    invalidLines,
    capabilities: { ...CLAUDE_CAPABILITIES },
    reportedUsage,
    usageTurns,
    events,
    compactions,
    modifiedFiles: [...modifiedFiles]
  };
}

/**
 * Stream-write a surgically trimmed Claude Code JSONL file.
 * - Assigns a fresh UUID `sessionId` when `fork` is true
 * - Repairs any broken `parentUuid` chain links across the entire stream
 * - Folds targeted `tool_result` / message bodies into 1-line traceable stubs
 *
 * @param {{
 *   sourcePath: string,
 *   destPath: string,
 *   targetsById: Map<string, { toolName?: string|null, origTokens: number, note?: string }>,
 *   newSessionId?: string | null,
 *   dropLineNumbers?: Set<number>
 * }} opts
 */
export async function writeTrimmedClaudeSession(opts) {
  const { sourcePath, destPath, targetsById, newSessionId = null, dropLineNumbers = new Set() } = opts;

  // Map lineNumber -> Map<blockIndex | 'root', targetMeta>
  const lineTargets = new Map();
  for (const [id, meta] of targetsById.entries()) {
    const m = /^L(\d+)(?::B(\d+))?$/.exec(id);
    if (!m) continue;
    const ln = Number(m[1]);
    const bIdx = m[2] !== undefined ? Number(m[2]) : 'root';
    if (!lineTargets.has(ln)) lineTargets.set(ln, new Map());
    lineTargets.get(ln).set(bIdx, meta);
  }

  const input = fs.createReadStream(sourcePath, { encoding: 'utf8', highWaterMark: 256 * 1024 });
  const rl = readline.createInterface({ input, crlfDelay: Infinity });
  const output = fs.createWriteStream(destPath, { encoding: 'utf8' });

  // Track dropped uuid -> surviving ancestor uuid to preserve parentUuid DAG integrity
  const droppedAncestorMap = new Map();
  let lastSurvivingUuid = null;
  let lineNumber = 0;
  let trimmedCount = 0;
  let writtenLines = 0;

  try {
    for await (const rawLine of rl) {
      lineNumber++;
      if (!rawLine || !rawLine.trim()) continue;
      const obj = JSON.parse(rawLine);

      if (dropLineNumbers.has(lineNumber)) {
        if (obj.uuid) {
          const parent = obj.parentUuid
            ? (droppedAncestorMap.get(obj.parentUuid) ?? obj.parentUuid)
            : lastSurvivingUuid;
          droppedAncestorMap.set(obj.uuid, parent);
        }
        continue;
      }

      if (newSessionId && typeof obj.sessionId === 'string') {
        obj.sessionId = newSessionId;
      }

      // Repair parentUuid if its parent was dropped or broken
      if (obj.parentUuid && droppedAncestorMap.has(obj.parentUuid)) {
        obj.parentUuid = droppedAncestorMap.get(obj.parentUuid) ?? null;
      }

      const targets = lineTargets.get(lineNumber);
      if (targets) {
        if (targets.has('root')) {
          const meta = targets.get('root');
          const stub = buildTrimStub(meta.toolName || obj.type || 'message', meta.origTokens, meta.note);
          if (typeof obj.message?.content === 'string') {
            obj.message.content = stub;
            trimmedCount++;
          } else if (typeof obj.content === 'string') {
            obj.content = stub;
            trimmedCount++;
          }
        }

        if (Array.isArray(obj.message?.content)) {
          for (const [bIdx, meta] of targets.entries()) {
            if (bIdx === 'root') continue;
            const blk = obj.message.content[bIdx];
            if (!blk || typeof blk !== 'object') continue;
            const stub = buildTrimStub(meta.toolName || blk.type || 'block', meta.origTokens, meta.note);
            if (blk.type === 'tool_result') {
              blk.content = Array.isArray(blk.content) ? [{ type: 'text', text: stub }] : stub;
              trimmedCount++;
            } else if (blk.type === 'text') {
              blk.text = stub;
              trimmedCount++;
            } else if (blk.type === 'thinking') {
              blk.thinking = stub;
              trimmedCount++;
            }
          }
        }
      }

      if (obj.uuid) lastSurvivingUuid = obj.uuid;
      const serialized = JSON.stringify(obj);
      if (!output.write(`${serialized}\n`)) {
        await new Promise((resolve) => output.once('drain', resolve));
      }
      writtenLines++;
    }
  } finally {
    rl.close();
    input.destroy();
    await new Promise((resolve, reject) => {
      output.end((err) => (err ? reject(err) : resolve()));
    });
  }

  return {
    trimmedCount,
    writtenLines,
    newSessionId: newSessionId || null
  };
}

/**
 * Default fork output path for a Claude Code session.
 * @param {string} sourcePath
 * @returns {{ destPath: string, newSessionId: string }}
 */
export function buildClaudeForkPath(sourcePath) {
  const newSessionId = crypto.randomUUID();
  const dir = path.dirname(sourcePath);
  return {
    destPath: path.join(dir, `${newSessionId}.jsonl`),
    newSessionId
  };
}
