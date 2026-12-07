import path from 'node:path';
import { peekHeadAndTail } from '../utils/files.mjs';
import { parseClaudeSession, peekClaudeSession, writeTrimmedClaudeSession, buildClaudeForkPath } from './claude.mjs';
import { parseCodexSession, peekCodexSession, writeTrimmedCodexSession, buildCodexForkPath } from './codex.mjs';
import { parseKikiSession, peekKikiSession } from './kiki.mjs';

const CODEX_HEAD_PATTERN = /"type"\s*:\s*"(?:session_meta|response_item|turn_context|token_usage_record|compacted|event_msg)"/;
const KIKI_HEAD_PATTERN = /"type"\s*:\s*"(?:runtime\.set_binding|profile\.bind|context\.append_message|context\.append_loop_event|TurnBegin|StepBegin|StatusUpdate|CompactionBegin|usage\.record|llm\.request)"|"(?:wire_version|protocol_version)"\s*:/;
const CLAUDE_HEAD_PATTERN = /"type"\s*:\s*"(?:user|assistant|system|summary)"/;
const CLAUDE_META_PATTERN = /"(?:sessionId|parentUuid|uuid)"\s*:/;

/**
 * Auto-detect which agent produced a JSONL session file by inspecting its head records
 * (64KB window + truncated-line structural fallback) before path heuristics.
 *
 * @param {string} filePath
 * @returns {Promise<'claude' | 'codex' | 'kiki'>}
 */
export async function detectAgentForFile(filePath) {
  const { headLines } = await peekHeadAndTail(filePath, 65536, 0);

  for (const line of headLines.slice(0, 20)) {
    try {
      const obj = JSON.parse(line);
      const t = obj.type;

      // Codex markers
      if (
        t === 'session_meta' ||
        t === 'response_item' ||
        t === 'turn_context' ||
        t === 'token_usage_record' ||
        t === 'compacted' ||
        t === 'event_msg'
      ) {
        return 'codex';
      }

      // Kiki markers
      if (
        t === 'runtime.set_binding' ||
        t === 'profile.bind' ||
        t === 'context.append_message' ||
        t === 'context.append_loop_event' ||
        t === 'TurnBegin' ||
        (t === 'metadata' && (obj.protocol_version !== undefined || obj.wire_version !== undefined))
      ) {
        return 'kiki';
      }

      // Claude Code markers
      if (
        (t === 'user' || t === 'assistant' || t === 'system' || t === 'summary') &&
        ('sessionId' in obj || 'parentUuid' in obj || 'uuid' in obj || obj.message?.role)
      ) {
        return 'claude';
      }
    } catch {
      // Fall through to structural inspection for >64KB truncated lines
    }
  }

  // Structural feature fallback when line 1 exceeds the 64KB peek window and cannot JSON.parse
  const rawHead = headLines.slice(0, 4).join('\n');
  if (rawHead) {
    if (CODEX_HEAD_PATTERN.test(rawHead)) return 'codex';
    if (KIKI_HEAD_PATTERN.test(rawHead)) return 'kiki';
    if (CLAUDE_HEAD_PATTERN.test(rawHead) && CLAUDE_META_PATTERN.test(rawHead)) return 'claude';
  }

  // Final fallback: path heuristics
  const normalized = filePath.replace(/\\/g, '/');
  if (normalized.includes('/.codex/') || path.basename(filePath).startsWith('rollout-')) return 'codex';
  if (normalized.includes('/.kiki/') || path.basename(filePath) === 'wire.jsonl') return 'kiki';
  return 'claude';
}

export const detectAdapter = detectAgentForFile;

/**
 * Peek lightweight session metadata without full-scanning the JSONL file.
 * @param {string} filePath
 * @param {'claude' | 'codex' | 'kiki'} [knownAgent]
 */
export async function peekSession(filePath, knownAgent) {
  const agent = knownAgent || await detectAgentForFile(filePath);
  if (agent === 'codex') return peekCodexSession(filePath);
  if (agent === 'kiki') return peekKikiSession(filePath);
  return peekClaudeSession(filePath);
}

/**
 * Stream-parse a session file with the matching adapter.
 * @param {string} filePath
 * @param {'claude' | 'codex' | 'kiki'} [knownAgent]
 */
export async function parseSession(filePath, knownAgent) {
  const agent = knownAgent || await detectAgentForFile(filePath);
  if (agent === 'codex') return parseCodexSession(filePath);
  if (agent === 'kiki') return parseKikiSession(filePath);
  return parseClaudeSession(filePath);
}

export {
  parseClaudeSession,
  peekClaudeSession,
  writeTrimmedClaudeSession,
  buildClaudeForkPath,
  parseCodexSession,
  peekCodexSession,
  writeTrimmedCodexSession,
  buildCodexForkPath,
  parseKikiSession,
  peekKikiSession
};
