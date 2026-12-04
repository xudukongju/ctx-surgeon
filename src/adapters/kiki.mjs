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
  const modifiedFiles = new Set();
  const toolCallMeta = new Map(); // toolCallId -> { toolName, readPaths, writePaths }

  const sidMatch = filePath.match(/sessions[\\/]([^\\/]+)[\\/]agents[\\/]/);
  const sessionId = sidMatch ? sidMatch[1] : path.basename(path.dirname(filePath));

  let cwd = null;
  let model = null;
  let startedAt = null;
  let endedAt = null;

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
    const ts = typeof obj.time === 'number'
      ? new Date(obj.time).toISOString()
      : (typeof obj.created_at === 'string' ? obj.created_at : null);

    if (ts) {
      if (!startedAt) startedAt = ts;
      endedAt = ts;
    }

    const type = obj.type;

    if (type === 'metadata') {
      return;
    }

    if (type === 'runtime.set_binding') {
      if (obj.workspaceId) cwd = obj.workspaceId;
      return;
    }

    if (type === 'profile.bind') {
      if (obj.modelAlias) model = obj.modelAlias;
      if (typeof obj.systemPrompt === 'string' && obj.systemPrompt.length > 0) {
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
          tokens: estimateTokens(obj.systemPrompt),
          bytes: Buffer.byteLength(obj.systemPrompt, 'utf8'),
          trimmable: false,
          trimmed: false,
          filePathsRead: [],
          filePathsWritten: [],
          preview: makeSafePreview(`profile.bind (${obj.profileName || 'main'} / ${obj.modelAlias || 'default'})`, 200)
        });
      }
      return;
    }

    if (type === 'usage.record' && obj.usage) {
      if (obj.model || obj.modelAlias) model = obj.model || obj.modelAlias;
      const u = obj.usage;
      const inputOther = Number(u.inputOther) || 0;
      const cacheRead = Number(u.inputCacheRead) || 0;
      const cacheWrite = Number(u.inputCacheCreation) || 0;
      const out = Number(u.output) || 0;
      reportedUsage.inputTokens += inputOther;
      reportedUsage.outputTokens += out;
      reportedUsage.cacheReadTokens += cacheRead;
      reportedUsage.cacheWriteTokens += cacheWrite;
      reportedUsage.lastContextTokens = inputOther + cacheRead + cacheWrite;
      reportedUsage.samples++;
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
    events,
    compactions,
    modifiedFiles: [...modifiedFiles]
  };
}
