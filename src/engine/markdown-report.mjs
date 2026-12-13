/**
 * Anonymized GitHub-Issue-Ready Markdown Autopsy Report Generator.
 *
 * Privacy & safety invariants:
 * - Default `anonymize: true`: exports zero raw conversation prose, zero unredacted
 *   tool output previews, zero home-directory paths (`/Users/<name>`), and zero secrets.
 * - Zero `<script>` tags and zero external resource URLs.
 * - Ready to paste directly into GitHub Issues, PR descriptions, or engineering notes.
 */

import path from 'node:path';
import { formatTokens, formatBytes } from '../utils/tokens.mjs';
import { anonymizePath, anonymizeText, redactSecrets } from '../utils/redact.mjs';
import { formatGapDuration, PRICING_NOTE, GRANULARITY_NOTE } from './cache.mjs';

const REPORT_VERSION = '0.3.0';
const SPARK_BARS = ['▁', '▂', '▃', '▄', '▅', '▆', '▇', '█'];

function escapeMdCell(val) {
  return String(val ?? '')
    .replace(/\r?\n/g, ' ')
    .replace(/\|/g, '\\|')
    .replace(/`/g, "'")
    .trim();
}

function formatUsd(val) {
  if (typeof val !== 'number' || !Number.isFinite(val)) return '—';
  if (val < 0.01) return `$${val.toFixed(4)}`;
  return `$${val.toFixed(2)}`;
}

function anonymizeSessionTitle(meta, isDemo, anonymize) {
  const rawName = path.basename(meta.filePath || meta.sessionId || 'session.jsonl');
  if (!anonymize) return redactSecrets(rawName);
  if (isDemo) return 'demo-session · orders-n-plus-one';
  const idStr = String(meta.sessionId || rawName).replace(/[^A-Za-z0-9_-]/g, '');
  const suffix = idStr.length >= 6 ? idStr.slice(-6) : 'redacted';
  return `${meta.agent || 'agent'}-session-••••${suffix}`;
}

function anonymizeAgentId(rawId, isDemo, anonymize) {
  const cleaned = redactSecrets(String(rawId || 'subagent')).replace(/[^A-Za-z0-9._-]/g, '');
  if (!anonymize || isDemo) return cleaned || 'subagent';
  if (cleaned.length <= 8) return `sub-${cleaned}`;
  return `sub-••••${cleaned.slice(-6)}`;
}

function formatTargetFileLabel(filePaths, opts) {
  if (!Array.isArray(filePaths) || filePaths.length === 0) return '—';
  const raw = filePaths[0];
  if (!opts.anonymize) return redactSecrets(raw);
  const anon = anonymizePath(raw, { cwd: opts.cwd, compact: true });
  if (anon.startsWith('~/workspace/')) {
    const rel = anon.slice('~/workspace/'.length);
    const parts = rel.split('/');
    return parts.length > 3 ? `…/${parts.slice(-2).join('/')}` : rel;
  }
  const parts = anon.split('/').filter(Boolean);
  return parts.length > 2 ? `…/${parts.slice(-2).join('/')}` : anon;
}

/**
 * Render a compact Unicode sparkline (▁▂▃▄▅▆▇█) of per-turn prompt-cache hit rate (0-100%).
 * Downsamples cleanly when there are more than `maxWidth` turns.
 *
 * @param {Array<{ hitRatePct: number }>} turns
 * @param {number} [maxWidth=48]
 * @returns {string}
 */
export function buildCacheSparkline(turns, maxWidth = 48) {
  if (!Array.isArray(turns) || turns.length === 0) return '(no cache telemetry)';
  let values;
  if (turns.length <= maxWidth) {
    values = turns.map((t) => Number(t.hitRatePct) || 0);
  } else {
    values = [];
    for (let i = 0; i < maxWidth; i++) {
      const start = Math.floor((i * turns.length) / maxWidth);
      const end = Math.max(start + 1, Math.floor(((i + 1) * turns.length) / maxWidth));
      let minV = 100;
      for (let j = start; j < end; j++) {
        const v = Number(turns[j].hitRatePct) || 0;
        if (v < minV) minV = v;
      }
      values.push(minV);
    }
  }
  return values.map((pct) => {
    const clamped = Math.max(0, Math.min(100, pct));
    const idx = Math.min(SPARK_BARS.length - 1, Math.floor((clamped / 100) * SPARK_BARS.length));
    return SPARK_BARS[idx];
  }).join('');
}

function formatCliffEvidence(c, opts) {
  if (c.cause === 'MODEL_SWITCH') {
    return `${c.prevModel || '?'} -> ${c.model || '?'}`;
  }
  if (c.cause === 'TTL_SILENT_DOWNGRADE_1H_TO_5M') {
    const ev = c.ttlEvidence || {};
    const fromT = ev.prior1hTurnIndex ? `1h T${ev.prior1hTurnIndex}` : '1h';
    const toT = ev.downgradeTurnIndex ? `5m T${ev.downgradeTurnIndex}` : '5m';
    return `${fromT} -> ${toT}; idle ${formatGapDuration(c.gapSec)}`;
  }
  if (c.cause === 'TTL_GAP_5M') {
    return `idle ${formatGapDuration(c.gapSec)} (>5m TTL)`;
  }
  if (c.cause === 'TTL_GAP_1H') {
    return `idle ${formatGapDuration(c.gapSec)} (>1h TTL)`;
  }
  if (c.cause === 'COMPACTION_RESET') {
    return 'compaction boundary';
  }
  const base = c.gapSec !== null && c.gapSec !== undefined
    ? `same model; idle ${formatGapDuration(c.gapSec)}`
    : 'same model; no compaction';
  return opts.anonymize ? anonymizeText(base, { cwd: opts.cwd }) : redactSecrets(base);
}

/**
 * Generate an anonymized, GitHub-Issue-ready Markdown autopsy report.
 *
 * @param {object} report - Output of `analyzeSession()` or `buildDemoReport()`
 * @param {{ anonymize?: boolean, generatedAt?: string }} [options]
 */
export function generateMarkdownReport(report, options = {}) {
  const anonymize = options.anonymize !== false;
  const meta = report.meta || report.session || {};
  const capabilities = report.capabilities || meta.capabilities || {};
  const totals = report.totals || {};
  const bloat = report.bloat || {};
  const cache = report.cacheAutopsy || { hasUsageData: false, turnCount: 0, totals: {}, dualTtl: null, cliffs: [], summary: {}, turns: [] };
  const dualTtl = cache.dualTtl || { hasDualTtlData: false, total5mWriteTokens: 0, total1hWriteTokens: 0, downgradeCount: 0, transitions: [] };
  const subTree = report.subagentTree || null;
  const generatedAt = options.generatedAt || new Date().toISOString().slice(0, 10);

  const isDemo = Boolean(capabilities.demo || String(meta.filePath || '').startsWith('demo://'));
  const agentBadge = String(meta.agent || 'session').toUpperCase();
  const titleLabel = anonymizeSessionTitle(meta, isDemo, anonymize);
  const modelLabel = meta.model ? anonymizeText(String(meta.model), { cwd: meta.cwd }) : 'unknown-model';
  const ctxWindowLabel = meta.contextWindow ? formatTokens(meta.contextWindow) : '200.0k';
  const fileSizeLabel = formatBytes(meta.fileSize || 0);
  const cwdLabel = meta.cwd
    ? (anonymize ? anonymizePath(meta.cwd, { cwd: meta.cwd }) : redactSecrets(meta.cwd))
    : null;

  const totalTokens = totals.tokens ?? 0;
  const hitRateDisplay = cache.hasUsageData && typeof cache.totals?.overallHitRatePct === 'number'
    ? `${cache.totals.overallHitRatePct.toFixed(1)}%`
    : 'N/A';
  const cliffCount = cache.summary?.cliffCount ?? (cache.cliffs?.length || 0);
  const extraTokens = cache.summary?.totalExtraTokens || 0;
  const extraUsd = cache.summary?.totalEstimatedExtraUsd ?? null;

  const readOnly = capabilities.forkTrim === false;
  const bloatTokens = readOnly ? (totals.bloatTokens || 0) : (totals.recommendedSavings || 0);
  const bloatPct = readOnly ? (totals.bloatPct || 0) : (totals.recommendedSavingsPct || 0);
  const privacyLabel = anonymize ? 'Anonymized (no prose / secrets / home paths)' : 'Unanonymized (secrets redacted)';

  const lines = [];
  lines.push(`### ctx-surgeon Session Autopsy — \`${escapeMdCell(titleLabel)}\``);
  lines.push('');
  const metaParts = [
    `**Agent:** \`${escapeMdCell(agentBadge)}\``,
    `**Model:** \`${escapeMdCell(modelLabel)}\``,
    `**Window:** \`${escapeMdCell(ctxWindowLabel)}\``,
    `**Size:** \`${escapeMdCell(fileSizeLabel)}\``,
    `**Date:** \`${escapeMdCell(generatedAt)}\``
  ];
  if (cwdLabel) metaParts.push(`**Workspace:** \`${escapeMdCell(cwdLabel)}\``);
  lines.push(`> ${metaParts.join(' · ')}  `);
  lines.push(`> **Privacy:** ${privacyLabel}`);
  lines.push('');

  // 1. Core metrics table
  lines.push('#### Core Metrics');
  lines.push('');
  lines.push('| Metric | Value | Detail |');
  lines.push('| --- | ---: | --- |');
  lines.push(`| Context Size | ${formatTokens(totalTokens)} | ${totals.toolOutputSharePct ?? 0}% tool output · ${meta.eventCount ?? 0} events |`);
  lines.push(`| Prompt Cache Hit Rate | ${hitRateDisplay} | ${cache.hasUsageData ? `${formatTokens(cache.totals?.cacheRead || 0)} read / ${formatTokens(cache.totals?.totalInput || 0)} input (${cache.turnCount} turns)` : 'No cache usage telemetry'} |`);
  lines.push(`| Cache Cliffs | ${cliffCount} | ${cliffCount > 0 ? `${formatTokens(extraTokens)} extra tokens${extraUsd !== null ? ` · ~${formatUsd(extraUsd)} ref` : ''}` : 'Zero prefix collapses'} |`);
  lines.push(`| ${readOnly ? 'Detected Bloat' : 'Recoverable Bloat'} | ${bloatTokens > 0 ? `${readOnly ? '' : '-'}${formatTokens(bloatTokens)}` : '0t'} | ${bloatPct}% of ${formatTokens(totalTokens)}${readOnly ? ' (read-only audit)' : ''} |`);
  if (dualTtl.hasDualTtlData) {
    lines.push(`| Dual-TTL Writes (5m / 1h) | ${formatTokens(dualTtl.total5mWriteTokens)} / ${formatTokens(dualTtl.total1hWriteTokens)} | ${dualTtl.downgradeCount > 0 ? `${dualTtl.downgradeCount} silent 1h -> 5m downgrade cliff(s)` : 'No silent 1h -> 5m downgrade detected'} |`);
  }
  if (subTree?.hasSubagents) {
    const taxCost = subTree.totals.hiddenSubagentTaxCostPct !== null
      ? ` · ${subTree.totals.hiddenSubagentTaxCostPct}% est. ref USD`
      : '';
    lines.push(`| Hidden Subagent Tax | ${subTree.totals.hiddenSubagentTaxTokensPct}% | ${subTree.subagentCount} subagent(s) · ${formatTokens(subTree.totals.subagentTokens)} / ${formatTokens(subTree.totals.totalTreeTokens)}${taxCost} |`);
  }
  lines.push('');

  // 2. Cache hit-rate sparkline
  if (cache.hasUsageData && Array.isArray(cache.turns) && cache.turns.length > 0) {
    const spark = buildCacheSparkline(cache.turns);
    const cliffTurns = (cache.cliffs || []).map((c) => `T${c.turnIndex}`).join(', ');
    lines.push('#### Cache Hit-Rate Timeline');
    lines.push('');
    lines.push(`\`${spark}\`  (${cache.turnCount} turns · peak cache ${formatTokens(cache.totals?.peakCacheRead || 0)}${cliffTurns ? ` · cliffs at ${cliffTurns}` : ''})`);
    lines.push('');
  }

  // 3. Dual-TTL Findings
  if (dualTtl.hasDualTtlData) {
    lines.push('#### Dual-TTL Ephemeral Cache (5m vs 1h)');
    lines.push('');
    lines.push(`- **5m Ephemeral Writes:** ${formatTokens(dualTtl.total5mWriteTokens)}${dualTtl.estimated5mWriteCostUsd !== null ? ` (~${formatUsd(dualTtl.estimated5mWriteCostUsd)} ref @ 1.25x)` : ''}`);
    lines.push(`- **1h Ephemeral Writes:** ${formatTokens(dualTtl.total1hWriteTokens)}${dualTtl.estimated1hWriteCostUsd !== null ? ` (~${formatUsd(dualTtl.estimated1hWriteCostUsd)} ref @ 2.0x)` : ''}${dualTtl.share1hPct !== null ? ` (${dualTtl.share1hPct}% of ephemeral writes)` : ''}`);
    if (dualTtl.estimated1hPremiumVs5mUsd !== null && dualTtl.total1hWriteTokens > 0) {
      lines.push(`- **1h vs 5m Write Premium:** ~${formatUsd(dualTtl.estimated1hPremiumVs5mUsd)} ref`);
    }
    if (dualTtl.downgradeCount > 0) {
      const wasteStr = dualTtl.estimatedDowngradeWasteUsd !== null
        ? ` (~${formatUsd(dualTtl.estimatedDowngradeWasteUsd)} ref cliff waste)`
        : '';
      lines.push(`- **Silent 1h -> 5m Downgrade Cliffs:** **${dualTtl.downgradeCount}**${wasteStr}`);
    }
    if (Array.isArray(dualTtl.serviceTiers) && dualTtl.serviceTiers.length > 0) {
      lines.push(`- **Service Tiers:** ${dualTtl.serviceTiers.map((t) => `\`${escapeMdCell(t)}\``).join(', ')}`);
    }
    lines.push('');
  }

  // 4. Cache Cliffs table
  const cliffs = Array.isArray(cache.cliffs) ? cache.cliffs : [];
  lines.push('#### Prompt-Cache Cliffs');
  lines.push('');
  if (cliffs.length === 0) {
    lines.push(cache.hasUsageData
      ? `No prompt-cache cliffs detected across ${cache.turnCount} turns.`
      : 'No per-turn prompt-cache usage records found in this session.');
  } else {
    lines.push('| Turn | Cause | Hit Drop | Evidence | Extra Tokens | Est. Ref USD |');
    lines.push('| --- | --- | --- | --- | ---: | ---: |');
    for (const c of cliffs.slice(0, 15)) {
      const turnLabel = `T${c.turnIndex}${c.lineNumber ? ` (L${c.lineNumber})` : ''}`;
      const drop = `${c.prevHitRatePct.toFixed(1)}% -> ${c.hitRatePct.toFixed(1)}%`;
      const ev = formatCliffEvidence(c, { anonymize, cwd: meta.cwd });
      lines.push(`| ${escapeMdCell(turnLabel)} | ${escapeMdCell(c.causeLabel || c.cause)} | ${escapeMdCell(drop)} | ${escapeMdCell(ev)} | ${formatTokens(c.extraUncachedTokens || 0)} | ${formatUsd(c.estimatedExtraUsd)} |`);
    }
  }
  lines.push('');

  // 5. Subagent Tree section
  if (subTree?.hasSubagents) {
    lines.push('#### Subagent Cost & Cache Tree');
    lines.push('');
    const taxParts = [
      `**Hidden Subagent Tax:** ${subTree.totals.hiddenSubagentTaxTokensPct}% of tree tokens (${formatTokens(subTree.totals.subagentTokens)} / ${formatTokens(subTree.totals.totalTreeTokens)})`
    ];
    if (subTree.totals.hiddenSubagentTaxCostPct !== null) {
      taxParts.push(`${subTree.totals.hiddenSubagentTaxCostPct}% of est. ref cost (${formatUsd(subTree.totals.subagentCostUsd)} / ${formatUsd(subTree.totals.totalTreeCostUsd)})`);
    }
    lines.push(taxParts.join(' · '));
    lines.push('');
    lines.push('| Node | Role | Model | Turns | Tokens | Cache Hit | Est. Ref USD | Alerts |');
    lines.push('| --- | --- | --- | ---: | ---: | ---: | ---: | --- |');
    const rootNode = subTree.root;
    lines.push(`| \`${escapeMdCell(anonymizeSessionTitle(meta, isDemo, anonymize))}\` | root | \`${escapeMdCell(rootNode.model || 'unknown')}\` | ${rootNode.turnCount} | ${formatTokens(rootNode.totalTokens)} | ${rootNode.overallHitRatePct !== null ? `${rootNode.overallHitRatePct}%` : 'N/A'} | ${formatUsd(rootNode.estimatedCostUsd)} | — |`);
    for (const child of subTree.children.slice(0, 20)) {
      const childName = anonymizeAgentId(child.agentId, isDemo, anonymize);
      const alertStr = child.alerts.length > 0 ? child.alerts.join(', ') : '—';
      lines.push(`| \`${escapeMdCell(childName)}\` | subagent | \`${escapeMdCell(child.model || 'unknown')}\` | ${child.turnCount} | ${formatTokens(child.totalTokens)} | ${child.overallHitRatePct !== null ? `${child.overallHitRatePct}%` : 'N/A'} | ${formatUsd(child.estimatedCostUsd)} | ${escapeMdCell(alertStr)} |`);
    }
    if (subTree.alerts.length > 0) {
      lines.push('');
      lines.push('**Subagent Alerts:**');
      for (const a of subTree.alerts) {
        const safeMsg = anonymize
          ? anonymizeText(a.message, { cwd: meta.cwd })
          : redactSecrets(a.message);
        const maskedMsg = (!isDemo && anonymize && a.agentId)
          ? safeMsg.split(a.agentId).join(anonymizeAgentId(a.agentId, isDemo, anonymize))
          : safeMsg;
        lines.push(`- **${escapeMdCell(a.code)}** (${escapeMdCell(a.severity)}): ${escapeMdCell(maskedMsg)}`);
      }
    }
    lines.push('');
  }

  // 6. Top Bloated Tool Outputs (metadata only, zero raw preview in anonymized mode)
  const giantList = Array.isArray(bloat.giantToolOutputs) ? bloat.giantToolOutputs.slice(0, 8) : [];
  if (giantList.length > 0) {
    lines.push('#### Top Bloated Tool Outputs');
    lines.push('');
    lines.push('| Event | Tool | Target File | Tokens | Share |');
    lines.push('| --- | --- | --- | ---: | ---: |');
    for (const b of giantList) {
      const fileLbl = formatTargetFileLabel(b.filePaths, { anonymize, cwd: meta.cwd });
      const sharePct = totalTokens > 0 ? `${((b.tokens / totalTokens) * 100).toFixed(1)}%` : '0.0%';
      lines.push(`| \`${escapeMdCell(b.id)}\` | \`${escapeMdCell(b.toolName || 'tool_output')}\` | \`${escapeMdCell(fileLbl)}\` | ${formatTokens(b.tokens)} | ${sharePct} |`);
    }
    lines.push('');
  }

  // 7. Reproduce locally
  lines.push('#### Reproduce Locally');
  lines.push('');
  lines.push('```bash');
  if (isDemo) {
    lines.push('npx ctx-surgeon inspect --demo --tree');
    lines.push('npx ctx-surgeon report --demo --format md');
  } else {
    lines.push('npx ctx-surgeon inspect <session.jsonl> --tree');
    lines.push('npx ctx-surgeon report <session.jsonl> --format md');
  }
  lines.push('```');
  lines.push('');
  lines.push(`<sub>${PRICING_NOTE} ${GRANULARITY_NOTE} Generated by ctx-surgeon v${REPORT_VERSION} (github.com/xudukongju/ctx-surgeon).</sub>`);
  lines.push('');

  const markdown = lines.join('\n');

  return {
    markdown,
    stats: {
      anonymized: anonymize,
      totalTokens,
      overallHitRatePct: cache.totals?.overallHitRatePct ?? null,
      cliffCount,
      downgradeCount: dualTtl.downgradeCount || 0,
      subagentCount: subTree?.subagentCount || 0,
      hiddenSubagentTaxTokensPct: subTree?.totals?.hiddenSubagentTaxTokensPct ?? 0,
      totalExtraTokens: extraTokens,
      totalEstimatedExtraUsd: extraUsd,
      recoverableTokens: bloatTokens,
      bytes: Buffer.byteLength(markdown, 'utf8')
    }
  };
}
