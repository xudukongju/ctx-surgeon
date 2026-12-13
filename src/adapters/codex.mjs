import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import crypto from 'node:crypto';
import { estimateTokens, estimateValueTokens, buildTrimStub } from '../utils/tokens.mjs';
import { makeSafePreview, redactSecrets } from '../utils/redact.mjs';
import { extractToolFilePaths, extractTextFromContent, peekHeadAndTail, streamLines } from '../utils/files.mjs';

export const CODEX_CAPABILITIES = Object.freeze({
  forkTrim: true,
  inPlaceTrim: true,
  handoff: true,
  archive: true
});

/**
 * Fast metadata peek from head + tail bytes only so 150MB+ Codex logs list in milliseconds.
 * @param {string} filePath
 */
export async function peekCodexSession(filePath) {
  const { size, mtimeMs, headLines, tailLines } = await peekHeadAndTail(filePath, 65536, 24576);
  let sessionId = null;
  let cwd = null;
  let model = null;
  let startedAt = null;
  let endedAt = null;
  let contextWindow = null;
  let title = '';

  for (const line of headLines) {
    try {
      const obj = JSON.parse(line);
      if (!startedAt && obj.timestamp) startedAt = obj.timestamp;
      if (obj.type === 'session_meta' && obj.payload) {
        sessionId = obj.payload.id || obj.payload.session_id || sessionId;
        cwd = obj.payload.cwd || cwd;
        contextWindow = obj.payload.context_window || contextWindow;
      } else if (obj.type === 'turn_context' && obj.payload) {
        if (!model && obj.payload.model) model = obj.payload.model;
        if (!cwd && obj.payload.cwd) cwd = obj.payload.cwd;
      } else if (obj.type === 'response_item' && obj.payload?.type === 'message' && obj.payload.role === 'user') {
        if (!title) {
          const text = extractTextFromContent(obj.payload.content);
          if (text && !text.startsWith('<environment_context>') && !text.startsWith('# AGENTS.md')) {
            title = makeSafePreview(text, 96);
          }
        }
      }
    } catch {
      // Ignore partial head line
    }
  }

  for (let i = tailLines.length - 1; i >= 0; i--) {
    try {
      const obj = JSON.parse(tailLines[i]);
      if (!endedAt && obj.timestamp) endedAt = obj.timestamp;
      if (!model && obj.type === 'turn_context' && obj.payload?.model) model = obj.payload.model;
      if (!contextWindow && obj.type === 'event_msg' && obj.payload?.type === 'token_count') {
        contextWindow = obj.payload.info?.model_context_window || contextWindow;
      }
      if (endedAt && model) break;
    } catch {
      // Ignore partial tail line
    }
  }

  return {
    agent: 'codex',
    filePath,
    fileName: path.basename(filePath),
    fileSize: size,
    mtimeMs,
    sessionId: sessionId || path.basename(filePath, '.jsonl'),
    cwd,
    model,
    startedAt,
    endedAt: endedAt || new Date(mtimeMs).toISOString(),
    contextWindow,
    title: title || path.basename(filePath, '.jsonl'),
    capabilities: { ...CODEX_CAPABILITIES }
  };
}

/**
 * Stream-parse a Codex CLI rollout JSONL session (150MB+ OOM-safe).
 * Supports: session_meta, turn_context, response_item (message, function_call, function_call_output,
 * custom_tool_call, custom_tool_call_output, reasoning, agent_message, compaction), compacted,
 * token_usage_record, and event_msg:token_count.
 *
 * @param {string} filePath
 */
export async function parseCodexSession(filePath) {
  const stat = await fs.promises.stat(filePath);
  const events = [];
  const compactions = [];
  const usageTurns = [];
  const usageTurnByRecordId = new Map();
  const modifiedFiles = new Set();
  const callMeta = new Map(); // call_id -> { toolName, readPaths, writePaths }

  let sessionId = null;
  let cwd = null;
  let model = null;
  let currentModel = null;
  let startedAt = null;
  let endedAt = null;
  let contextWindow = null;
  let pendingCompaction = false;
  let hasThinkingSinceUsage = false;
  let lastRecordUsageSig = null;
  let lastTotalUsageSig = null;
  let sawTokenUsageRecord = false;
  let fallbackTotalUsage = null;

  let lastObservedInputTokens = 0;

  const { totalLines, invalidLines } = await streamLines(filePath, (line, lineNumber, byteLength) => {
    // Fast pre-check for giant compacted lines or noisy non-display event_msg types without losing accuracy
    const obj = JSON.parse(line);
    const ts = obj.timestamp || null;
    if (ts) {
      if (!startedAt) startedAt = ts;
      endedAt = ts;
    }

    const type = obj.type;
    const payload = obj.payload;

    if (type === 'session_meta' && payload) {
      sessionId = payload.id || payload.session_id || sessionId;
      cwd = payload.cwd || cwd;
      if (payload.context_window) contextWindow = Number(payload.context_window) || contextWindow;
      const baseInstr = typeof payload.base_instructions === 'string'
        ? payload.base_instructions
        : (payload.base_instructions?.text || '');
      if (baseInstr) {
        events.push({
          id: `L${lineNumber}`,
          index: events.length,
          lineNumber,
          blockIndex: null,
          kind: 'system',
          role: 'system',
          toolName: 'session_meta',
          callId: null,
          timestamp: ts,
          tokens: estimateTokens(baseInstr),
          bytes: Buffer.byteLength(baseInstr, 'utf8'),
          trimmable: false,
          trimmed: false,
          filePathsRead: [],
          filePathsWritten: [],
          preview: makeSafePreview(`session_meta (${payload.originator || 'codex'})`, 200)
        });
      }
      return;
    }

    if (type === 'turn_context' && payload) {
      const turnModel = payload.model || payload.collaboration_mode?.settings?.model || null;
      if (turnModel) {
        model = turnModel;
        currentModel = turnModel;
      }
      if (!cwd && payload.cwd) cwd = payload.cwd;
      return;
    }

    if (type === 'token_usage_record' && payload?.usage) {
      const u = payload.usage;
      const rawInput = Math.max(0, Number(u.input_tokens) || 0);
      const out = Math.max(0, Number(u.output_tokens) || 0);
      const cached = Math.max(0, Number(u.cached_input_tokens) || 0);
      const cacheWrite = Math.max(0, Number(u.cache_write_input_tokens) || 0);
      const reasoning = Math.max(0, Number(u.reasoning_output_tokens) || 0);
      const uncachedInput = Math.max(0, rawInput - cached - cacheWrite);
      const totalInput = uncachedInput + cached + cacheWrite;
      const turnModel = payload.model || currentModel || model || null;
      if (payload.model) {
        if (!model) model = payload.model;
        currentModel = payload.model;
      }

      lastObservedInputTokens = rawInput;
      sawTokenUsageRecord = true;
      lastRecordUsageSig = `${rawInput}:${out}`;

      if (totalInput > 0 || out > 0) {
        const recordId = [payload.id, payload.response_id, payload.request_id, payload.message_id]
          .find((v) => typeof v === 'string' && v.length > 0) || null;
        if (recordId && usageTurnByRecordId.has(recordId)) {
          const prevTurn = usageTurns[usageTurnByRecordId.get(recordId)];
          prevTurn.uncachedInput = Math.max(prevTurn.uncachedInput, uncachedInput);
          prevTurn.cacheRead = Math.max(prevTurn.cacheRead, cached);
          prevTurn.cacheCreation = Math.max(prevTurn.cacheCreation, cacheWrite);
          prevTurn.output = Math.max(prevTurn.output, out);
          prevTurn.reasoning = Math.max(prevTurn.reasoning || 0, reasoning);
          prevTurn.totalInput = prevTurn.uncachedInput + prevTurn.cacheRead + prevTurn.cacheCreation;
          prevTurn.hasThinking = prevTurn.hasThinking || hasThinkingSinceUsage || reasoning > 0;
          if (ts) prevTurn.timestamp = ts;
          if (turnModel) prevTurn.model = turnModel;
        } else {
          const turn = {
            turnIndex: usageTurns.length + 1,
            lineNumber,
            timestamp: ts,
            model: turnModel,
            uncachedInput,
            cacheRead: cached,
            cacheCreation: cacheWrite,
            output: out,
            reasoning,
            totalInput,
            hadCompactionBefore: pendingCompaction,
            hasThinking: hasThinkingSinceUsage || reasoning > 0,
            source: 'codex.token_usage_record'
          };
          if (recordId) usageTurnByRecordId.set(recordId, usageTurns.length);
          usageTurns.push(turn);
          pendingCompaction = false;
          hasThinkingSinceUsage = false;
        }
      }
      return;
    }

    if (type === 'event_msg' && payload?.type === 'token_count') {
      const info = payload.info;
      if (info) {
        if (info.model_context_window) {
          contextWindow = Number(info.model_context_window) || contextWindow;
        }
        const lastU = info.last_token_usage;
        if (lastU && typeof lastU.input_tokens === 'number') {
          lastObservedInputTokens = lastU.input_tokens;
        }
        if (info.total_token_usage && typeof info.total_token_usage === 'object') {
          const tu = info.total_token_usage;
          fallbackTotalUsage = {
            inputTokens: Math.max(0, Number(tu.input_tokens) || 0),
            outputTokens: Math.max(0, Number(tu.output_tokens) || 0),
            cacheReadTokens: Math.max(0, Number(tu.cached_input_tokens) || 0),
            cacheWriteTokens: Math.max(0, Number(tu.cache_write_input_tokens) || 0),
            reasoningTokens: Math.max(0, Number(tu.reasoning_output_tokens) || 0)
          };
        }

        // Only ever extract per-turn metrics from `last_token_usage` (never cumulative `total_token_usage`).
        if (lastU && typeof lastU === 'object') {
          const rawInput = Math.max(0, Number(lastU.input_tokens) || 0);
          const out = Math.max(0, Number(lastU.output_tokens) || 0);
          const cached = Math.max(0, Number(lastU.cached_input_tokens) || 0);
          const cacheWrite = Math.max(0, Number(lastU.cache_write_input_tokens) || 0);
          const reasoning = Math.max(0, Number(lastU.reasoning_output_tokens) || 0);
          const uncachedInput = Math.max(0, rawInput - cached - cacheWrite);
          const totalInput = uncachedInput + cached + cacheWrite;

          const lastSig = `${rawInput}:${out}`;
          const tot = info.total_token_usage;
          const totalSig = tot && typeof tot === 'object'
            ? `${Number(tot.input_tokens) || 0}:${Number(tot.cached_input_tokens) || 0}:${Number(tot.output_tokens) || 0}`
            : null;

          const duplicatesRecord = sawTokenUsageRecord && lastRecordUsageSig === lastSig;
          const unchangedTotal = totalSig !== null && totalSig === lastTotalUsageSig;

          if (totalSig !== null) lastTotalUsageSig = totalSig;

          if (!duplicatesRecord && !unchangedTotal && (totalInput > 0 || out > 0)) {
            usageTurns.push({
              turnIndex: usageTurns.length + 1,
              lineNumber,
              timestamp: ts,
              model: currentModel || model || null,
              uncachedInput,
              cacheRead: cached,
              cacheCreation: cacheWrite,
              output: out,
              reasoning,
              totalInput,
              hadCompactionBefore: pendingCompaction,
              hasThinking: hasThinkingSinceUsage || reasoning > 0,
              source: 'codex.token_count.last'
            });
            pendingCompaction = false;
            hasThinkingSinceUsage = false;
          }
        }
      }
      return;
    }

    if (type === 'compacted') {
      const msg = typeof payload?.message === 'string' ? payload.message : '';
      const winNum = payload?.window_number ?? compactions.length + 1;
      const histCount = Array.isArray(payload?.replacement_history) ? payload.replacement_history.length : 0;
      const tokensBefore = payload?.latest_token_usage_record?.usage?.input_tokens ?? (lastObservedInputTokens || null);
      const summaryText = msg || `Compaction window #${winNum} (${histCount} replacement items)`;
      const idx = events.length;
      events.push({
        id: `L${lineNumber}`,
        index: idx,
        lineNumber,
        blockIndex: null,
        kind: 'compaction',
        role: 'system',
        toolName: 'compacted',
        callId: null,
        timestamp: ts,
        tokens: msg ? estimateTokens(msg) : Math.min(2000, Math.round(byteLength / 16)),
        bytes: byteLength,
        trimmable: false,
        trimmed: false,
        filePathsRead: [],
        filePathsWritten: [],
        preview: makeSafePreview(summaryText, 220),
        handoffText: msg ? redactSecrets(msg).slice(0, 1200) : undefined
      });
      compactions.push({
        id: `C${compactions.length + 1}`,
        eventIndex: idx,
        lineNumber,
        timestamp: ts,
        kind: 'compacted',
        tokensBefore,
        tokensAfter: null,
        summaryPreview: makeSafePreview(summaryText, 200)
      });
      pendingCompaction = true;
      return;
    }

    if (type !== 'response_item' || !payload || typeof payload !== 'object') {
      return;
    }

    const pType = payload.type;

    if (pType === 'message') {
      const role = payload.role || 'assistant';
      const text = extractTextFromContent(payload.content);
      const tokens = estimateTokens(text);
      const trimmed = text.trimStart().startsWith('[ctx-surgeon trimmed:');
      const kind = role === 'user' ? 'user' : (role === 'system' || role === 'developer' ? 'system' : 'assistant');
      events.push({
        id: `L${lineNumber}`,
        index: events.length,
        lineNumber,
        blockIndex: null,
        kind,
        role,
        toolName: null,
        callId: null,
        timestamp: ts,
        tokens,
        bytes: Buffer.byteLength(text, 'utf8'),
        trimmable: !trimmed && kind !== 'system' && tokens > 200,
        trimmed,
        filePathsRead: [],
        filePathsWritten: [],
        preview: makeSafePreview(text, 220),
        handoffText: kind !== 'system' ? redactSecrets(text).slice(0, 1200) : undefined
      });
    } else if (pType === 'agent_message') {
      const text = extractTextFromContent(payload.content);
      const tokens = estimateTokens(text);
      const trimmed = text.trimStart().startsWith('[ctx-surgeon trimmed:');
      events.push({
        id: `L${lineNumber}`,
        index: events.length,
        lineNumber,
        blockIndex: null,
        kind: 'assistant',
        role: 'assistant',
        toolName: payload.author ? `agent:${payload.author}` : 'agent_message',
        callId: null,
        timestamp: ts,
        tokens,
        bytes: Buffer.byteLength(text, 'utf8'),
        trimmable: !trimmed && tokens > 200,
        trimmed,
        filePathsRead: [],
        filePathsWritten: [],
        preview: makeSafePreview(text, 220),
        handoffText: redactSecrets(text).slice(0, 1000)
      });
    } else if (pType === 'function_call' || pType === 'custom_tool_call') {
      const toolName = payload.name || pType;
      const rawArgs = pType === 'function_call' ? payload.arguments : payload.input;
      const { readPaths, writePaths } = extractToolFilePaths(toolName, rawArgs);
      for (const wp of writePaths) modifiedFiles.add(wp);
      if (payload.call_id) {
        callMeta.set(payload.call_id, { toolName, readPaths, writePaths });
      }
      const tokens = estimateValueTokens(rawArgs);
      const rawPreview = typeof rawArgs === 'string' ? rawArgs : JSON.stringify(rawArgs ?? {});
      events.push({
        id: `L${lineNumber}`,
        index: events.length,
        lineNumber,
        blockIndex: null,
        kind: 'tool_call',
        role: 'assistant',
        toolName,
        callId: payload.call_id || null,
        timestamp: ts,
        tokens,
        bytes: Buffer.byteLength(rawPreview, 'utf8'),
        trimmable: false,
        trimmed: false,
        filePathsRead: readPaths,
        filePathsWritten: writePaths,
        preview: makeSafePreview(`${toolName}(${rawPreview})`, 220)
      });
    } else if (pType === 'function_call_output' || pType === 'custom_tool_call_output') {
      const meta = payload.call_id ? callMeta.get(payload.call_id) : null;
      const toolName = payload.name || meta?.toolName || pType;
      const text = extractTextFromContent(payload.output);
      const tokens = estimateTokens(text);
      const trimmed = text.trimStart().startsWith('[ctx-surgeon trimmed:');
      events.push({
        id: `L${lineNumber}`,
        index: events.length,
        lineNumber,
        blockIndex: null,
        kind: 'tool_output',
        role: 'tool',
        toolName,
        callId: payload.call_id || null,
        timestamp: ts,
        tokens,
        bytes: Buffer.byteLength(text, 'utf8'),
        trimmable: !trimmed && tokens > 60,
        trimmed,
        filePathsRead: meta?.readPaths || [],
        filePathsWritten: [],
        preview: makeSafePreview(text, 220)
      });
    } else if (pType === 'reasoning') {
      hasThinkingSinceUsage = true;
      const summaryText = Array.isArray(payload.summary)
        ? payload.summary.map((s) => (typeof s === 'string' ? s : (s?.text || ''))).join('\n')
        : extractTextFromContent(payload.summary);
      // Encrypted reasoning tokens are opaque; estimate conservatively from summary + encrypted payload size
      const encLen = typeof payload.encrypted_content === 'string' ? payload.encrypted_content.length : 0;
      const tokens = summaryText ? estimateTokens(summaryText) : Math.max(1, Math.round(encLen / 16));
      events.push({
        id: `L${lineNumber}`,
        index: events.length,
        lineNumber,
        blockIndex: null,
        kind: 'thinking',
        role: 'assistant',
        toolName: 'reasoning',
        callId: null,
        timestamp: ts,
        tokens,
        bytes: byteLength,
        trimmable: false,
        trimmed: false,
        filePathsRead: [],
        filePathsWritten: [],
        preview: makeSafePreview(summaryText || `encrypted reasoning (${Math.round(encLen / 1024)} KB)`, 200)
      });
    } else if (pType === 'compaction') {
      const text = extractTextFromContent(payload.summary || payload.content || payload.encrypted_content || '');
      const idx = events.length;
      events.push({
        id: `L${lineNumber}`,
        index: idx,
        lineNumber,
        blockIndex: null,
        kind: 'compaction',
        role: 'system',
        toolName: 'compaction',
        callId: null,
        timestamp: ts,
        tokens: estimateTokens(text),
        bytes: byteLength,
        trimmable: false,
        trimmed: false,
        filePathsRead: [],
        filePathsWritten: [],
        preview: makeSafePreview(text || 'response_item compaction checkpoint', 220)
      });
      compactions.push({
        id: `C${compactions.length + 1}`,
        eventIndex: idx,
        lineNumber,
        timestamp: ts,
        kind: 'compacted',
        tokensBefore: lastObservedInputTokens || null,
        tokensAfter: null,
        summaryPreview: makeSafePreview(text || 'response_item compaction checkpoint', 200)
      });
      pendingCompaction = true;
    }
  });

  const reportedUsage = {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
    lastContextTokens: lastObservedInputTokens || 0,
    samples: 0
  };
  let maxObservedInput = lastObservedInputTokens || 0;
  if (usageTurns.length > 0) {
    for (const t of usageTurns) {
      reportedUsage.inputTokens += t.totalInput;
      reportedUsage.outputTokens += t.output;
      reportedUsage.cacheReadTokens += t.cacheRead;
      reportedUsage.cacheWriteTokens += t.cacheCreation;
      reportedUsage.reasoningTokens += t.reasoning || 0;
      if (t.totalInput > maxObservedInput) maxObservedInput = t.totalInput;
    }
    reportedUsage.samples = usageTurns.length;
    if (!reportedUsage.lastContextTokens) {
      reportedUsage.lastContextTokens = usageTurns[usageTurns.length - 1].totalInput;
    }
  } else if (fallbackTotalUsage) {
    reportedUsage.inputTokens = fallbackTotalUsage.inputTokens;
    reportedUsage.outputTokens = fallbackTotalUsage.outputTokens;
    reportedUsage.cacheReadTokens = fallbackTotalUsage.cacheReadTokens;
    reportedUsage.cacheWriteTokens = fallbackTotalUsage.cacheWriteTokens;
    reportedUsage.reasoningTokens = fallbackTotalUsage.reasoningTokens;
    reportedUsage.samples = 1;
  }

  let resolvedContextWindow = contextWindow || 272_000;
  if (maxObservedInput > resolvedContextWindow) {
    resolvedContextWindow = maxObservedInput > 400_000 ? 1_000_000 : 400_000;
  }

  return {
    agent: 'codex',
    filePath,
    fileSize: stat.size,
    sessionId: sessionId || path.basename(filePath, '.jsonl'),
    cwd,
    model,
    startedAt,
    endedAt: endedAt || new Date(stat.mtimeMs).toISOString(),
    contextWindow: resolvedContextWindow,
    totalLines,
    invalidLines,
    capabilities: { ...CODEX_CAPABILITIES },
    reportedUsage,
    usageTurns,
    events,
    compactions,
    modifiedFiles: [...modifiedFiles]
  };
}

/**
 * Stream-write a surgically trimmed Codex CLI rollout JSONL file.
 * Streams line-by-line so 150MB+ files never spike memory.
 *
 * @param {{
 *   sourcePath: string,
 *   destPath: string,
 *   targetsById: Map<string, { toolName?: string|null, origTokens: number, note?: string }>,
 *   newSessionId?: string | null
 * }} opts
 */
export async function writeTrimmedCodexSession(opts) {
  const { sourcePath, destPath, targetsById, newSessionId = null } = opts;

  const lineTargets = new Map();
  for (const [id, meta] of targetsById.entries()) {
    const m = /^L(\d+)$/.exec(id);
    if (!m) continue;
    lineTargets.set(Number(m[1]), meta);
  }

  const input = fs.createReadStream(sourcePath, { encoding: 'utf8', highWaterMark: 256 * 1024 });
  const rl = readline.createInterface({ input, crlfDelay: Infinity });
  const output = fs.createWriteStream(destPath, { encoding: 'utf8' });

  let lineNumber = 0;
  let trimmedCount = 0;
  let writtenLines = 0;
  let sessionMetaRewritten = false;

  try {
    for await (const rawLine of rl) {
      lineNumber++;
      if (!rawLine || !rawLine.trim()) continue;

      const meta = lineTargets.get(lineNumber);
      let outLine = rawLine;

      // Fast path: untouched lines only need parsing until the first session_meta is rewritten on fork
      const needsSessionRewrite = Boolean(newSessionId) && !sessionMetaRewritten && rawLine.includes('"session_meta"');
      if (meta || needsSessionRewrite) {
        const obj = JSON.parse(rawLine);

        if (newSessionId && !sessionMetaRewritten && obj.type === 'session_meta' && obj.payload) {
          if (typeof obj.payload.id === 'string') obj.payload.id = newSessionId;
          if (typeof obj.payload.session_id === 'string') obj.payload.session_id = newSessionId;
          sessionMetaRewritten = true;
        }

        if (meta && obj.type === 'response_item' && obj.payload) {
          const p = obj.payload;
          const stub = buildTrimStub(meta.toolName || p.name || p.type || 'output', meta.origTokens, meta.note);
          if (p.type === 'function_call_output' || p.type === 'custom_tool_call_output') {
            p.output = Array.isArray(p.output) ? [{ type: 'input_text', text: stub }] : stub;
            trimmedCount++;
          } else if (p.type === 'message' || p.type === 'agent_message') {
            const isAssistant = p.type === 'agent_message' || p.role === 'assistant' || p.role === 'agent_message';
            const itemType = isAssistant ? 'output_text' : 'input_text';
            p.content = Array.isArray(p.content) ? [{ type: itemType, text: stub }] : stub;
            trimmedCount++;
          }
        }

        outLine = JSON.stringify(obj);
      }

      if (!output.write(`${outLine}\n`)) {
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
 * Build a Codex rollout fork filename in the same directory:
 * `rollout-<YYYY-MM-DDTHH-mm-ss>-<new-uuid>.jsonl`
 * @param {string} sourcePath
 * @returns {{ destPath: string, newSessionId: string }}
 */
export function buildCodexForkPath(sourcePath) {
  const newSessionId = crypto.randomUUID();
  const stamp = new Date().toISOString().replace(/\.\d{3}Z$/, '').replace(/:/g, '-');
  const dir = path.dirname(sourcePath);
  return {
    destPath: path.join(dir, `rollout-${stamp}-${newSessionId}.jsonl`),
    newSessionId
  };
}
