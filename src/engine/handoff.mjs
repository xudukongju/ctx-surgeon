import { analyzeSession } from './analyzer.mjs';
import { redactSecretsWithReport } from '../utils/redact.mjs';
import { estimateTokens, formatTokens } from '../utils/tokens.mjs';

const DECISION_RE = /\b(decid(?:ed|e)|constraint|must not|never|always|agreed|keep|avoid|architecture|requirement|invariant|rule|fixed|root cause|trade-?off|chosen|using|switch(?:ed)? to)\b|决定|约束|必须|严禁|方案|根因|采用|保持/i;
const OPEN_ISSUE_RE = /\b(todo|fixme|remaining|next step|blocker|failing|pending|unresolved|still need|open issue|left to|follow-?up)\b|待办|阻塞|尚未|下一步|遗留|未完成|需要继续/i;

/**
 * Generate a clean, secret-redacted, cross-agent Handoff Pack ready to paste into a fresh session.
 *
 * @param {string | object} input - File path or pre-computed analysis report
 * @param {{
 *   to?: 'claude' | 'codex' | 'markdown',
 *   selectedIds?: string[],
 *   maxHighSignalTurns?: number
 * }} [options]
 */
export async function generateHandoffPack(input, options = {}) {
  const target = normalizeTarget(options.to);
  const report = typeof input === 'string' ? await analyzeSession(input) : input;
  const maxTurns = Number(options.maxHighSignalTurns) > 0 ? Number(options.maxHighSignalTurns) : 10;
  const selectedSet = Array.isArray(options.selectedIds) && options.selectedIds.length > 0
    ? new Set(options.selectedIds)
    : null;

  const events = report.events || [];
  const userEvents = events.filter((e) => e.kind === 'user' && e.handoffText && !e.trimmed);
  const assistantEvents = events.filter((e) => e.kind === 'assistant' && e.handoffText && !e.trimmed);
  const compactionEvents = events.filter((e) => e.kind === 'compaction' && e.handoffText);

  // 1. Goal: synthesize from initial user prompt + latest user steering (if distinct)
  const goalParts = [];
  if (userEvents.length > 0) {
    goalParts.push(trimParagraph(userEvents[0].handoffText, 600));
  }
  if (userEvents.length > 1) {
    const latestUser = userEvents[userEvents.length - 1];
    if (latestUser.id !== userEvents[0].id) {
      goalParts.push(`Latest direction: ${trimParagraph(latestUser.handoffText, 380)}`);
    }
  }
  const goalText = goalParts.length > 0
    ? goalParts.join('\n\n')
    : 'Continue the engineering task from the active workspace state.';

  // 2. Workspace & Modified Files
  const modifiedFiles = [...new Set(report.modifiedFiles || [])].slice(0, 30);
  const frequentlyReadFiles = (report.bloat?.repeatedFileReads || [])
    .slice(0, 10)
    .map((r) => `${r.filePath} (read ${r.readCount}x)`);

  // 3. Key Decisions & Constraints extracted from assistant & compaction prose
  const decisions = [];
  const seenDecisionKeys = new Set();
  for (const ev of [...compactionEvents, ...assistantEvents.slice(-24)]) {
    const lines = String(ev.handoffText || '').split(/\n+/);
    for (const line of lines) {
      const cleaned = line.replace(/^[-*•\d.)\s]+/, '').trim();
      if (cleaned.length < 24 || cleaned.length > 260) continue;
      if (!DECISION_RE.test(cleaned)) continue;
      const key = cleaned.toLowerCase().slice(0, 64);
      if (seenDecisionKeys.has(key)) continue;
      seenDecisionKeys.add(key);
      decisions.push(cleaned);
      if (decisions.length >= 8) break;
    }
    if (decisions.length >= 8) break;
  }

  // 4. Open Issues & Next Steps
  const openIssues = [];
  const seenOpenKeys = new Set();
  for (const ev of [...userEvents.slice(-4), ...assistantEvents.slice(-12)].reverse()) {
    const lines = String(ev.handoffText || '').split(/\n+/);
    for (const line of lines) {
      const cleaned = line.replace(/^[-*•\d.)\s]+/, '').trim();
      if (cleaned.length < 18 || cleaned.length > 260) continue;
      if (!OPEN_ISSUE_RE.test(cleaned)) continue;
      const key = cleaned.toLowerCase().slice(0, 64);
      if (seenOpenKeys.has(key)) continue;
      seenOpenKeys.add(key);
      openIssues.push(cleaned);
      if (openIssues.length >= 6) break;
    }
    if (openIssues.length >= 6) break;
  }

  // 5. Selected High-Signal Context (explicitly curated IDs, or recent high-signal user/assistant turns without tool bloat)
  let highSignalEvents = [];
  if (selectedSet) {
    highSignalEvents = events
      .filter((e) => selectedSet.has(e.id) && (e.kind === 'user' || e.kind === 'assistant' || e.kind === 'compaction'))
      .slice(0, maxTurns);
  }
  if (highSignalEvents.length === 0) {
    const conversational = events.filter(
      (e) => (e.kind === 'user' || e.kind === 'assistant' || e.kind === 'compaction') &&
        !e.trimmed &&
        Boolean(e.handoffText)
    );
    // Take first user turn + latest compaction + tail conversational turns
    const picked = new Map();
    if (userEvents[0]) picked.set(userEvents[0].id, userEvents[0]);
    if (compactionEvents.length > 0) {
      const lastComp = compactionEvents[compactionEvents.length - 1];
      picked.set(lastComp.id, lastComp);
    }
    for (const ev of conversational.slice(-(maxTurns - picked.size))) {
      picked.set(ev.id, ev);
    }
    highSignalEvents = [...picked.values()].sort((a, b) => a.index - b.index);
  }

  const rawContent = formatHandoffForTarget(target, {
    report,
    goalText,
    modifiedFiles,
    frequentlyReadFiles,
    decisions,
    openIssues,
    highSignalEvents
  });

  // Final defense-in-depth secret redaction pass
  const { text: content, redactions, matchedTypes } = redactSecretsWithReport(rawContent);
  const packTokens = estimateTokens(content);
  const originalTokens = report.totals?.tokens || 0;
  const compressionPct = originalTokens > 0
    ? Number((Math.max(0, 1 - packTokens / originalTokens) * 100).toFixed(1))
    : 0;

  return {
    target,
    sourceAgent: report.meta.agent,
    sessionId: report.meta.sessionId,
    content,
    stats: {
      originalTokens,
      packTokens,
      compressionPct,
      includedTurns: highSignalEvents.length,
      redactions,
      redactedTypes: matchedTypes
    }
  };
}

function normalizeTarget(to) {
  const val = String(to || 'markdown').toLowerCase();
  if (val === 'claude' || val === 'codex' || val === 'markdown') return val;
  return 'markdown';
}

function trimParagraph(text, maxChars) {
  const normalized = String(text || '').replace(/\r\n/g, '\n').trim();
  if (normalized.length <= maxChars) return normalized;
  return `${normalized.slice(0, maxChars - 1).trimEnd()}…`;
}

function formatHandoffForTarget(target, ctx) {
  const {
    report,
    goalText,
    modifiedFiles,
    frequentlyReadFiles,
    decisions,
    openIssues,
    highSignalEvents
  } = ctx;

  const headerNote = target === 'claude'
    ? 'Continue this engineering session in Claude Code. Prior noisy tool outputs were stripped; rely on workspace files as ground truth and resume cleanly.'
    : target === 'codex'
      ? 'Continue this engineering session in Codex CLI. Prior verbose tool outputs were stripped; verify modified files directly before making further edits.'
      : 'Clean cross-agent handoff pack distilled by ctx-surgeon (noisy tool outputs excluded, credentials redacted).';

  const sections = [];

  if (target === 'claude') {
    sections.push('<session_handoff source="' + report.meta.agent + '" generated_by="ctx-surgeon">');
    sections.push(headerNote);
    sections.push('');
  } else if (target === 'codex') {
    sections.push('# Codex Continuation Handoff');
    sections.push(`> ${headerNote}`);
    sections.push('');
  } else {
    sections.push('# Session Handoff Pack');
    sections.push(`> ${headerNote}`);
    sections.push('');
  }

  sections.push(`- **Source Agent**: \`${report.meta.agent}\``);
  if (report.meta.model) sections.push(`- **Prior Model**: \`${report.meta.model}\``);
  sections.push(`- **Original Context Size**: ~${formatTokens(report.totals.tokens)} tokens (${report.meta.eventCount} events, ${report.bloat.giantToolOutputs.length} giant tool outputs stripped)`);
  sections.push('');

  sections.push('## 1. Goal');
  sections.push(goalText);
  sections.push('');

  sections.push('## 2. Workspace & Modified Files');
  if (report.meta.cwd) {
    sections.push(`- **Working Directory**: \`${report.meta.cwd}\``);
  }
  if (modifiedFiles.length > 0) {
    sections.push('- **Modified Files**:');
    for (const f of modifiedFiles) sections.push(`  - \`${f}\``);
  } else {
    sections.push('- **Modified Files**: None recorded via write/patch tool calls.');
  }
  if (frequentlyReadFiles.length > 0) {
    sections.push('- **Hot Files (Frequently Inspected)**:');
    for (const f of frequentlyReadFiles) sections.push(`  - \`${f}\``);
  }
  sections.push('');

  sections.push('## 3. Key Decisions & Constraints');
  if (decisions.length > 0) {
    for (const d of decisions) sections.push(`- ${d}`);
  } else {
    sections.push('- Follow existing codebase conventions and verify edits directly against tests.');
  }
  sections.push('');

  sections.push('## 4. Open Issues');
  if (openIssues.length > 0) {
    for (const item of openIssues) sections.push(`- ${item}`);
  } else {
    sections.push('- Confirm remaining verification checks and complete any unfinished task items.');
  }
  sections.push('');

  sections.push('## 5. Selected High-Signal Context');
  if (highSignalEvents.length > 0) {
    for (const ev of highSignalEvents) {
      const label = ev.kind === 'user' ? 'User' : (ev.kind === 'compaction' ? 'Compaction Summary' : 'Assistant');
      sections.push(`### [${ev.id}] ${label}`);
      sections.push(trimParagraph(ev.handoffText || ev.preview, 700));
      sections.push('');
    }
  } else {
    sections.push('_No high-signal conversational turns found._');
    sections.push('');
  }

  if (target === 'claude') {
    sections.push('</session_handoff>');
  }

  return sections.join('\n').trim() + '\n';
}
