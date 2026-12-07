import fs from 'node:fs';
import path from 'node:path';
import { estimateTokens, estimateValueTokens } from '../utils/tokens.mjs';
import { makeSafePreview, redactSecrets } from '../utils/redact.mjs';
import { extractToolFilePaths, extractTextFromContent, peekHeadAndTail, streamLines } from '../utils/files.mjs';

export const KIKI_CAPABILITIES = Object.freeze({
  forkTrim: false,
  inPlaceTrim: false,
  handoff: true,
  archive: true,
  trimDisabledReason: 'Kiki wire.jsonl is an append-only event-sourced log. Use X-Ray diagnostics, Export Handoff Pack, or Archive Snapshot instead of mutating wire events.'
});

/**
 * Fast metadata peek for Kiki wire.jsonl files.
 * @param {string} filePath
 */
export async function peekKikiSession(filePath) {
  const { size, mtimeMs, headLines, tailLines } = await peekHeadAndTail(filePath, 24576, 16384);
  let sessionId = null;
  let cwd = null;
  let model = null;
  let startedAt = null;
  let endedAt = null;
  let title = '';

  // Infer session directory ID from .../sessions/<session_id>/agents/main/wire.jsonl
  const match = filePath.match(/sessions[\\/]([^\\/]+)[\\/]agents[\\/]/);
  if (match) sessionId = match[1];

  for (const line of headLines) {
    try {
      const obj = JSON.parse(line);
      if (!startedAt) {
        if (obj.created_at) startedAt = obj.created_at;
        else if (typeof obj.time === 'number') startedAt = new Date(obj.time).toISOString();
      }
      if (obj.type === 'runtime.set_binding') {
        if (obj.workspaceId) cwd = obj.workspaceId;
      } else if (obj.type === 'profile.bind') {
        if (!model && obj.modelAlias) model = obj.modelAlias;
      } else if (obj.type === 'context.append_message' && obj.message?.role === 'user') {
        if (!title) {
          const text = extractTextFromContent(obj.message.content);
          if (text) title = makeSafePreview(text, 96);
        }
      }
    } catch {
      // Ignore partial head line
    }
  }

  for (let i = tailLines.length - 1; i >= 0; i--) {
    try {
      const obj = JSON.parse(tailLines[i]);
      if (!endedAt && typeof obj.time === 'number') {
        endedAt = new Date(obj.time).toISOString();
      }
      if (!model && obj.type === 'usage.record' && (obj.model || obj.modelAlias)) {
        model = obj.model || obj.modelAlias;
      }
      if (endedAt && model) break;
    } catch {
      // Ignore partial tail line
    }
  }

  return {
    agent: 'kiki',
    filePath,
    fileName: path.basename(filePath),
    fileSize: size,
    mtimeMs,
    sessionId: sessionId || path.basename(path.dirname(filePath)),
    cwd,
    model,
    startedAt,
    endedAt: endedAt || new Date(mtimeMs).toISOString(),
    title: title || sessionId || 'wire.jsonl',
    capabilities: { ...KIKI_CAPABILITIES }
  };
}

/**
 * Stream-parse a Kiki event-sourced wire.jsonl file into the unified session model.
 * Explicitly sets capabilities.forkTrim = false so neither CLI nor UI pretends to mutate event logs.
 *
 * @param {string} filePath
 */
export async function parseKikiSession(filePath) {
  const stat = await fs.promises.stat(filePath);
  const events = [];
  const compactions = [];
  const usageTurns = [];
  const modifiedFiles = new Set();
  const toolCallMeta = new Map(); // toolCallId -> { toolName, readPaths, writePaths }

  const sidMatch = filePath.match(/sessions[\\/]([^\\/]+)[\\/]agents[\\/]/);
  const sessionId = sidMatch ? sidMatch[1] : path.basename(path.dirname(filePath));

  let cwd = null;
  let model = null;
  let currentModel = null;
  let startedAt = null;
  let endedAt = null;
  let pendingCompaction = false;
  let hasThinkingSinceUsage = false;

  const reportedUsage = {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
    lastContextTokens: 0,
    samples: 0
  };

  const { totalLines, invalidLines } = await streamLines(filePath, (line, lineNumber, byteLength) => {
    const obj = JSON.parse(line);
    const rawNumTs = typeof obj.time === 'number'
      ? obj.time
      : (typeof obj.timestamp === 'number' ? (obj.timestamp < 1e12 ? obj.timestamp * 1000 : obj.timestamp) : null);
    const ts = rawNumTs !== null
      ? new Date(rawNumTs).toISOString()
      : (typeof obj.created_at === 'string'
        ? obj.created_at
        : (typeof obj.timestamp === 'string' ? obj.timestamp : null));

    if (ts) {
      if (!startedAt) startedAt = ts;
      endedAt = ts;
    }

    const type = obj.type || obj.message?.type;
    const envelope = obj.type ? obj : (obj.message?.payload || obj.message || {});

    if (type === 'metadata') {
      return;
    }

    if (type === 'runtime.set_binding') {
      if (envelope.workspaceId) cwd = envelope.workspaceId;
      return;
    }

    if (type === 'profile.bind') {
      const boundModel = envelope.modelAlias || envelope.model || null;
      if (boundModel) {
        if (!model) model = boundModel;
        currentModel = boundModel;
      }
      if (typeof envelope.systemPrompt === 'string' && envelope.systemPrompt.length > 0) {
        events.push({
          id: `L${lineNumber}`,
          index: events.length,
          lineNumber,
          blockIndex: null,
          kind: 'system',
          role: 'system',
          toolName: 'profile.bind',
          callId: null,
          timestamp: ts,
          tokens: estimateTokens(envelope.systemPrompt),
          bytes: Buffer.byteLength(envelope.systemPrompt, 'utf8'),
          trimmable: false,
          trimmed: false,
          filePathsRead: [],
          filePathsWritten: [],
          preview: makeSafePreview(`profile.bind (${envelope.profileName || 'main'} / ${boundModel || 'default'})`, 200)
        });
      }
      return;
    }

    if (type === 'agent.model_switch') {
      const nextModel = envelope.toModel || envelope.to_model || envelope.modelAlias || envelope.config?.modelAlias || envelope.model || null;
      if (nextModel) {
        if (!model) model = nextModel;
        currentModel = nextModel;
      }
      return;
    }

    if (type === 'llm.request') {
      const reqModel = envelope.model || envelope.modelAlias || null;
      if (reqModel) {
        if (!model) model = reqModel;
        currentModel = reqModel;
      }
      return;
    }

    if (type === 'full_compaction.begin' || type === 'CompactionBegin') {
      pendingCompaction = true;
      return;
    }

    const statusUsageObj = type === 'StatusUpdate'
      ? (envelope.payload?.token_usage || envelope.token_usage || envelope.usage)
      : null;
    const recordUsageObj = type === 'usage.record'
      ? (envelope.usage || envelope.payload?.usage || null)
      : null;

    if ((recordUsageObj && typeof recordUsageObj === 'object') || (statusUsageObj && typeof statusUsageObj === 'object')) {
      const u = recordUsageObj || statusUsageObj;
      const explicitModel = envelope.model || envelope.modelAlias || envelope.payload?.model || null;
      const turnModel = explicitModel || currentModel || model || null;
      if (explicitModel) {
        model = explicitModel;
        currentModel = explicitModel;
      }
      const inputOther = Math.max(0, Number(u.inputOther ?? u.input_other) || 0);
      const cacheRead = Math.max(0, Number(u.inputCacheRead ?? u.input_cache_read) || 0);
      const cacheWrite = Math.max(0, Number(u.inputCacheCreation ?? u.input_cache_creation) || 0);
      const out = Math.max(0, Number(u.output) || 0);
      const totalInput = inputOther + cacheRead + cacheWrite;

      reportedUsage.inputTokens += inputOther;
      reportedUsage.outputTokens += out;
      reportedUsage.cacheReadTokens += cacheRead;
      reportedUsage.cacheWriteTokens += cacheWrite;
      reportedUsage.lastContextTokens = totalInput;
      reportedUsage.samples++;

      if (totalInput > 0 || out > 0) {
        usageTurns.push({
          turnIndex: usageTurns.length + 1,
          lineNumber,
          timestamp: ts,
          model: turnModel,
          uncachedInput: inputOther,
          cacheRead,
          cacheCreation: cacheWrite,
          output: out,
          totalInput,
          hadCompactionBefore: pendingCompaction,
          hasThinking: hasThinkingSinceUsage,
          source: type === 'usage.record' ? 'kiki.usage.record' : 'kiki.status_update'
        });
        pendingCompaction = false;
        hasThinkingSinceUsage = false;
      }
      return;
    }

    if (type === 'token_counting.measured') {
      if (typeof obj.tokens === 'number' && obj.tokens > 0) {
        reportedUsage.lastContextTokens = obj.tokens;
      }
      return;
    }

    if (type === 'context.apply_compaction') {
      const summary = typeof obj.summary === 'string' ? obj.summary : (typeof obj.contextSummary === 'string' ? obj.contextSummary : '');
      const idx = events.length;
      const tokensAfter = typeof obj.tokensAfter === 'number' ? obj.tokensAfter : estimateTokens(summary);
      const tokensBefore = typeof obj.tokensBefore === 'number' ? obj.tokensBefore : null;
      events.push({
        id: `L${lineNumber}`,
        index: idx,
        lineNumber,
        blockIndex: null,
        kind: 'compaction',
        role: 'system',
        toolName: 'context.apply_compaction',
        callId: null,
        timestamp: ts,
        tokens: estimateTokens(summary),
        bytes: byteLength,
        trimmable: false,
        trimmed: false,
        filePathsRead: [],
        filePathsWritten: [],
        preview: makeSafePreview(summary || `Compaction (${obj.strategy || 'auto'}, ${obj.compactedCount || 0} msgs)`, 220),
        handoffText: redactSecrets(summary).slice(0, 1400)
      });
      compactions.push({
        id: `C${compactions.length + 1}`,
        eventIndex: idx,
        lineNumber,
        timestamp: ts,
        kind: 'apply_compaction',
        tokensBefore,
        tokensAfter,
        summaryPreview: makeSafePreview(summary || `Compacted ${obj.compactedCount || 0} messages`, 200)
      });
      pendingCompaction = true;
      return;
    }

    if (type === 'context.append_message' && obj.message) {
      const msg = obj.message;
      const role = msg.role || 'user';
      const text = extractTextFromContent(msg.content);
      if (!text) return;
      const kind = role === 'user' ? 'user' : (role === 'system' ? 'system' : 'assistant');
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
        tokens: estimateTokens(text),
        bytes: Buffer.byteLength(text, 'utf8'),
        trimmable: false,
        trimmed: false,
        filePathsRead: [],
        filePathsWritten: [],
        preview: makeSafePreview(text, 220),
        handoffText: kind !== 'system' ? redactSecrets(text).slice(0, 1200) : undefined
      });
      return;
    }

    if (type === 'context.append_loop_event' && obj.event) {
      const ev = obj.event;
      const evType = ev.type;

      if (evType === 'content.part' && ev.part) {
        const part = ev.part;
        const isThink = part.type === 'think' || typeof part.think === 'string';
        if (isThink) hasThinkingSinceUsage = true;
        const text = isThink ? (part.think || '') : extractTextFromContent(part);
        if (!text) return;
        events.push({
          id: `L${lineNumber}`,
          index: events.length,
          lineNumber,
          blockIndex: null,
          kind: isThink ? 'thinking' : 'assistant',
          role: 'assistant',
          toolName: null,
          callId: null,
          timestamp: ts,
          tokens: estimateTokens(text),
          bytes: Buffer.byteLength(text, 'utf8'),
          trimmable: false,
          trimmed: false,
          filePathsRead: [],
          filePathsWritten: [],
          preview: makeSafePreview(text, 220),
          handoffText: !isThink ? redactSecrets(text).slice(0, 1200) : undefined
        });
      } else if (evType === 'tool.call') {
        const toolName = ev.name || 'tool';
        const { readPaths, writePaths } = extractToolFilePaths(toolName, ev.args);
        for (const wp of writePaths) modifiedFiles.add(wp);
        if (ev.toolCallId) {
          toolCallMeta.set(ev.toolCallId, { toolName, readPaths, writePaths });
        }
        const rawPreview = typeof ev.args === 'string' ? ev.args : JSON.stringify(ev.args ?? {});
        events.push({
          id: `L${lineNumber}`,
          index: events.length,
          lineNumber,
          blockIndex: null,
          kind: 'tool_call',
          role: 'assistant',
          toolName,
          callId: ev.toolCallId || null,
          timestamp: ts,
          tokens: estimateValueTokens(ev.args),
          bytes: Buffer.byteLength(rawPreview, 'utf8'),
          trimmable: false,
          trimmed: false,
          filePathsRead: readPaths,
          filePathsWritten: writePaths,
          preview: makeSafePreview(`${toolName}(${rawPreview})`, 220)
        });
      } else if (evType === 'tool.result') {
        const meta = ev.toolCallId ? toolCallMeta.get(ev.toolCallId) : null;
        const toolName = meta?.toolName || 'tool.result';
        const text = extractTextFromContent(ev.result);
        events.push({
          id: `L${lineNumber}`,
          index: events.length,
          lineNumber,
          blockIndex: null,
          kind: 'tool_output',
          role: 'tool',
          toolName,
          callId: ev.toolCallId || null,
          timestamp: ts,
          tokens: estimateTokens(text),
          bytes: Buffer.byteLength(text, 'utf8'),
          trimmable: false,
          trimmed: false,
          filePathsRead: meta?.readPaths || [],
          filePathsWritten: [],
          preview: makeSafePreview(text, 220)
        });
      }
      // step.begin and step.end are structural markers without independent token payload
    }
  });

  return {
    agent: 'kiki',
    filePath,
    fileSize: stat.size,
    sessionId,
    cwd,
    model,
    startedAt,
    endedAt: endedAt || new Date(stat.mtimeMs).toISOString(),
    contextWindow: 200_000,
    totalLines,
    invalidLines,
    capabilities: { ...KIKI_CAPABILITIES },
    reportedUsage,
    usageTurns,
    events,
    compactions,
    modifiedFiles: [...modifiedFiles]
  };
}
