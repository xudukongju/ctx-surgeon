/**
 * Multi-Session Fleet Summary Engine (v0.3.0).
 *
 * Scans local Claude Code, Codex CLI, and Kiki JSONL sessions within a recent
 * time window (e.g. 7d / 30d) in strictly read-only mode and aggregates:
 * - Cross-agent session counts & context/token volume
 * - Prompt-cache hit rate (weighted & mean) + cache cliff counts by root cause
 * - Dual-TTL 1h -> 5m silent downgrade frequency & estimated waste
 * - Subagent fleet footprint, Hidden Subagent Tax %, and alert tallies
 * - Top problem sessions ranked by cache/subagent waste
 */

import path from 'node:path';
import { discoverSessions } from '../discovery.mjs';
import { analyzeSession } from './analyzer.mjs';
import { CAUSE_LABELS, PRICING_NOTE } from './cache.mjs';
import { formatTokens } from '../utils/tokens.mjs';
import { anonymizeText, redactSecrets } from '../utils/redact.mjs';

const DEFAULT_MAX_FILE_BYTES = 50 * 1024 * 1024; // 50 MiB guard per session file

function round1(val) {
  return Math.round(val * 10) / 10;
}

function round4(val) {
  return Math.round(val * 10000) / 10000;
}

function formatUsd(val) {
  if (typeof val !== 'number' || !Number.isFinite(val)) return '—';
  if (val < 0.01) return `$${val.toFixed(4)}`;
  return `$${val.toFixed(2)}`;
}

function anonymizeFleetSessionLabel(entry, anonymize) {
  const base = path.basename(entry.filePath || entry.sessionId || 'session.jsonl');
  if (!anonymize) return redactSecrets(base);
  const idStr = String(entry.sessionId || base).replace(/[^A-Za-z0-9_-]/g, '');
  const suffix = idStr.length >= 6 ? idStr.slice(-6) : 'redacted';
  return `${entry.agent || 'agent'}-••••${suffix}`;
}

function escapeMdCell(val) {
  return String(val ?? '')
    .replace(/\r?\n/g, ' ')
    .replace(/\|/g, '\\|')
    .replace(/`/g, "'")
    .trim();
}

/**
 * Summarize local agent sessions over a trailing N-day window.
 * Strictly read-only: never mutates any session file and safely skips unreadable/corrupt logs.
 *
 * @param {{
 *   days?: number,
 *   agent?: 'all'|'claude'|'codex'|'kiki',
 *   dir?: string,
 *   homeDir?: string,
 *   limit?: number,
 *   maxAnalyzeFileBytes?: number,
 *   nowMs?: number
 * }} [options]
 */
export async function summarizeFleet(options = {}) {
  const daysRaw = Number(options.days);
  const windowDays = Number.isFinite(daysRaw) && daysRaw > 0 ? daysRaw : 7;
  const agentFilter = options.agent || 'all';
  const limitRaw = Number(options.limit);
  const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(limitRaw, 500) : 200;
  const maxFileBytes = Number(options.maxAnalyzeFileBytes) > 0
    ? Number(options.maxAnalyzeFileBytes)
    : DEFAULT_MAX_FILE_BYTES;
  const nowMs = typeof options.nowMs === 'number' ? options.nowMs : Date.now();
  const cutoffMs = nowMs - windowDays * 86_400_000;

  const discovered = await discoverSessions({
    agent: agentFilter,
    dir: options.dir,
    homeDir: options.homeDir,
    limit,
    sort: 'mtime',
    includeSubagents: false
  });

  const inWindow = discovered.sessions.filter((s) => (s.mtimeMs || 0) >= cutoffMs);

  const byAgent = {
    claude: { sessions: 0, contextTokens: 0, cliffs: 0, downgrades: 0, subagents: 0, extraTokens: 0, estimatedExtraUsd: 0 },
    codex: { sessions: 0, contextTokens: 0, cliffs: 0, downgrades: 0, subagents: 0, extraTokens: 0, estimatedExtraUsd: 0 },
    kiki: { sessions: 0, contextTokens: 0, cliffs: 0, downgrades: 0, subagents: 0, extraTokens: 0, estimatedExtraUsd: 0 }
  };

  const cliffsByCause = {};
  const subagentAlertsByCode = {
    SUBAGENT_MODEL_DRIFT: 0,
    SUBAGENT_FANOUT_SPIKE: 0,
    SUBAGENT_COLD_CACHE: 0
  };

  let analyzedSessions = 0;
  const skippedFiles = [];
  const sessionSummaries = [];

  let totalContextTokens = 0;
  let totalCacheRead = 0;
  let totalCacheCreation = 0;
  let totalUncachedInput = 0;
  let totalInputTokens = 0;
  let hitRateSum = 0;
  let hitRateCount = 0;

  let totalCliffs = 0;
  let totalExtraTokens = 0;
  let totalEstimatedExtraUsd = 0;
  let pricedCliffSeen = false;

  let dualTtlSessions = 0;
  let total5mWriteTokens = 0;
  let total1hWriteTokens = 0;
  let totalDowngrades = 0;
  let totalDowngradeWasteUsd = 0;
  let pricedDowngradeSeen = false;

  let sessionsWithSubagents = 0;
  let totalSubagentCount = 0;
  let rootTreeTokens = 0;
  let subagentTreeTokens = 0;
  let rootTreeCostUsd = 0;
  let subagentTreeCostUsd = 0;
  let pricedTreeSeen = false;

  for (const entry of inWindow) {
    if ((entry.fileSize || 0) > maxFileBytes) {
      skippedFiles.push({
        agent: entry.agent,
        fileName: path.basename(entry.filePath),
        reason: `exceeds ${Math.round(maxFileBytes / (1024 * 1024))} MiB fleet scan cap`
      });
      continue;
    }

    let report;
    try {
      report = await analyzeSession(entry.filePath, {
        subagentFiles: entry.subagentFiles || [],
        subagentTreeOptions: { maxSubagentFileBytes: maxFileBytes }
      });
    } catch (err) {
      skippedFiles.push({
        agent: entry.agent,
        fileName: path.basename(entry.filePath),
        reason: err instanceof Error ? err.message : String(err)
      });
      continue;
    }

    analyzedSessions++;
    const agentKey = byAgent[report.meta.agent] ? report.meta.agent : 'claude';
    const agentBucket = byAgent[agentKey];
    agentBucket.sessions++;

    const ctxTokens = report.totals?.tokens || 0;
    totalContextTokens += ctxTokens;
    agentBucket.contextTokens += ctxTokens;

    const ca = report.cacheAutopsy || {};
    if (ca.hasUsageData && ca.totals) {
      totalCacheRead += ca.totals.cacheRead || 0;
      totalCacheCreation += ca.totals.cacheCreation || 0;
      totalUncachedInput += ca.totals.uncachedInput || 0;
      totalInputTokens += ca.totals.totalInput || 0;
      if (typeof ca.totals.overallHitRatePct === 'number') {
        hitRateSum += ca.totals.overallHitRatePct;
        hitRateCount++;
      }
    }

    const cliffCount = ca.summary?.cliffCount || 0;
    const extraTokens = ca.summary?.totalExtraTokens || 0;
    const extraUsd = ca.summary?.totalEstimatedExtraUsd ?? null;
    totalCliffs += cliffCount;
    totalExtraTokens += extraTokens;
    agentBucket.cliffs += cliffCount;
    agentBucket.extraTokens += extraTokens;
    if (typeof extraUsd === 'number') {
      totalEstimatedExtraUsd += extraUsd;
      agentBucket.estimatedExtraUsd = round4(agentBucket.estimatedExtraUsd + extraUsd);
      pricedCliffSeen = true;
    }

    for (const cl of ca.cliffs || []) {
      cliffsByCause[cl.cause] = (cliffsByCause[cl.cause] || 0) + 1;
    }

    const dualTtl = ca.dualTtl;
    const downgradeCount = dualTtl?.downgradeCount || 0;
    if (dualTtl?.hasDualTtlData) {
      dualTtlSessions++;
      total5mWriteTokens += dualTtl.total5mWriteTokens || 0;
      total1hWriteTokens += dualTtl.total1hWriteTokens || 0;
      totalDowngrades += downgradeCount;
      agentBucket.downgrades += downgradeCount;
      if (typeof dualTtl.estimatedDowngradeWasteUsd === 'number') {
        totalDowngradeWasteUsd += dualTtl.estimatedDowngradeWasteUsd;
        pricedDowngradeSeen = true;
      }
    }

    const subTree = report.subagentTree;
    const subCount = subTree?.subagentCount || 0;
    const hiddenTaxTokensPct = subTree?.totals?.hiddenSubagentTaxTokensPct || 0;
    const alertCount = subTree?.alerts?.length || 0;
    if (subTree?.hasSubagents) {
      sessionsWithSubagents++;
      totalSubagentCount += subCount;
      agentBucket.subagents += subCount;
      rootTreeTokens += subTree.totals.rootTokens || 0;
      subagentTreeTokens += subTree.totals.subagentTokens || 0;
      if (typeof subTree.totals.totalTreeCostUsd === 'number') {
        rootTreeCostUsd += subTree.totals.rootCostUsd || 0;
        subagentTreeCostUsd += subTree.totals.subagentCostUsd || 0;
        pricedTreeSeen = true;
      }
      for (const alert of subTree.alerts || []) {
        if (alert.code in subagentAlertsByCode) {
          subagentAlertsByCode[alert.code]++;
        }
      }
    }

    const severityScore =
      downgradeCount * 60 +
      cliffCount * 15 +
      alertCount * 20 +
      (hiddenTaxTokensPct >= 30 ? 25 : 0) +
      Math.round(extraTokens / 10_000) +
      (typeof extraUsd === 'number' ? Math.round(extraUsd * 20) : 0);

    sessionSummaries.push({
      sessionLabel: anonymizeFleetSessionLabel(entry, true),
      sessionId: report.meta.sessionId || entry.sessionId,
      agent: report.meta.agent,
      model: report.meta.model || null,
      contextWindow: report.meta.contextWindow || null,
      mtimeMs: entry.mtimeMs,
      contextTokens: ctxTokens,
      overallHitRatePct: ca.hasUsageData ? (ca.totals?.overallHitRatePct ?? null) : null,
      cliffCount,
      downgradeCount,
      extraTokens,
      estimatedExtraUsd: extraUsd,
      subagentCount: subCount,
      hiddenSubagentTaxTokensPct: hiddenTaxTokensPct,
      alertCount,
      severityScore
    });
  }

  sessionSummaries.sort((a, b) =>
    b.severityScore - a.severityScore ||
    b.extraTokens - a.extraTokens ||
    b.contextTokens - a.contextTokens
  );

  const weightedHitRatePct = totalInputTokens > 0
    ? round1((totalCacheRead / totalInputTokens) * 100)
    : null;
  const averageHitRatePct = hitRateCount > 0
    ? round1(hitRateSum / hitRateCount)
    : null;

  const totalTreeTokens = rootTreeTokens + subagentTreeTokens;
  const hiddenSubagentTaxTokensPct = totalTreeTokens > 0
    ? round1((subagentTreeTokens / totalTreeTokens) * 100)
    : 0;
  const totalTreeCostUsd = rootTreeCostUsd + subagentTreeCostUsd;
  const hiddenSubagentTaxCostPct = pricedTreeSeen && totalTreeCostUsd > 0
    ? round1((subagentTreeCostUsd / totalTreeCostUsd) * 100)
    : null;

  return {
    version: '0.3.0',
    windowDays,
    agentFilter,
    cutoffIso: new Date(cutoffMs).toISOString(),
    generatedAt: new Date(nowMs).toISOString(),
    discoveredTotal: discovered.totalDiscovered,
    discoveredInWindow: inWindow.length,
    analyzedSessions,
    skippedCount: skippedFiles.length,
    skippedFiles,
    byAgent,
    totals: {
      contextTokens: totalContextTokens,
      cacheReadTokens: totalCacheRead,
      cacheCreationTokens: totalCacheCreation,
      uncachedInputTokens: totalUncachedInput,
      totalInputTokens,
      weightedHitRatePct,
      averageHitRatePct,
      cliffCount: totalCliffs,
      cliffsByCause,
      totalExtraTokens,
      totalEstimatedExtraUsd: totalCliffs === 0 ? 0 : (pricedCliffSeen ? round4(totalEstimatedExtraUsd) : null),
      dualTtlSessions,
      total5mWriteTokens,
      total1hWriteTokens,
      downgradeCount: totalDowngrades,
      estimatedDowngradeWasteUsd: totalDowngrades === 0 ? 0 : (pricedDowngradeSeen ? round4(totalDowngradeWasteUsd) : null),
      sessionsWithSubagents,
      totalSubagentCount,
      rootTreeTokens,
      subagentTreeTokens,
      totalTreeTokens,
      hiddenSubagentTaxTokensPct,
      hiddenSubagentTaxCostPct,
      subagentAlertsByCode
    },
    topProblemSessions: sessionSummaries.slice(0, 10),
    pricingNote: PRICING_NOTE
  };
}

/**
 * Format a Fleet Summary into an anonymized, GitHub/Slack-ready Markdown digest.
 *
 * @param {object} summary - Output of `summarizeFleet()`
 * @param {{ anonymize?: boolean }} [options]
 */
export function formatFleetSummaryMarkdown(summary, options = {}) {
  const anonymize = options.anonymize !== false;
  const t = summary.totals || {};
  const lines = [];

  lines.push(`### ctx-surgeon ${summary.windowDays}-Day Fleet Audit`);
  lines.push('');
  lines.push(
    `> **Window:** Last ${summary.windowDays} day(s) · **Agent Scope:** \`${escapeMdCell(summary.agentFilter)}\` · ` +
    `**Analyzed:** ${summary.analyzedSessions} session(s)${summary.skippedCount > 0 ? ` (${summary.skippedCount} skipped)` : ''} · ` +
    `**Privacy:** ${anonymize ? 'Anonymized (zero prose / home paths / secrets)' : 'Standard'}`
  );
  lines.push('');

  lines.push('#### Fleet KPIs');
  lines.push('');
  lines.push('| Metric | Value | Detail |');
  lines.push('| --- | ---: | --- |');
  lines.push(`| Analyzed Sessions | ${summary.analyzedSessions} | Claude ${summary.byAgent.claude.sessions} · Codex ${summary.byAgent.codex.sessions} · Kiki ${summary.byAgent.kiki.sessions} |`);
  lines.push(`| Weighted Cache Hit Rate | ${t.weightedHitRatePct !== null ? `${t.weightedHitRatePct}%` : 'N/A'} | ${formatTokens(t.cacheReadTokens || 0)} read / ${formatTokens(t.totalInputTokens || 0)} input |`);
  lines.push(`| Cache Cliffs | ${t.cliffCount || 0} | ${formatTokens(t.totalExtraTokens || 0)} extra tokens${t.totalEstimatedExtraUsd !== null ? ` · ~${formatUsd(t.totalEstimatedExtraUsd)} ref` : ''} |`);
  lines.push(`| Silent 1h -> 5m Downgrades | ${t.downgradeCount || 0} | ${t.dualTtlSessions || 0} Dual-TTL session(s)${t.estimatedDowngradeWasteUsd !== null && t.downgradeCount > 0 ? ` · ~${formatUsd(t.estimatedDowngradeWasteUsd)} ref waste` : ''} |`);
  lines.push(`| Subagent Fleet & Tax | ${t.totalSubagentCount || 0} subagent(s) | ${t.sessionsWithSubagents || 0} parent session(s) · Hidden Tax ${t.hiddenSubagentTaxTokensPct ?? 0}% tokens${t.hiddenSubagentTaxCostPct !== null ? ` / ${t.hiddenSubagentTaxCostPct}% est. USD` : ''} |`);
  lines.push('');

  const causeEntries = Object.entries(t.cliffsByCause || {}).sort((a, b) => b[1] - a[1]);
  if (causeEntries.length > 0) {
    lines.push('#### Cache Cliff Breakdown');
    lines.push('');
    lines.push('| Root Cause | Count |');
    lines.push('| --- | ---: |');
    for (const [cause, count] of causeEntries) {
      lines.push(`| ${escapeMdCell(CAUSE_LABELS[cause] || cause)} (\`${escapeMdCell(cause)}\`) | ${count} |`);
    }
    lines.push('');
  }

  const top = Array.isArray(summary.topProblemSessions) ? summary.topProblemSessions : [];
  if (top.length > 0) {
    lines.push('#### Top Problem Sessions');
    lines.push('');
    lines.push('| Session | Agent | Model | Cache Hit | Cliffs | 1h->5m | Subagents | Hidden Tax | Est. Extra USD |');
    lines.push('| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |');
    for (const s of top) {
      const label = anonymize ? s.sessionLabel : redactSecrets(s.sessionId || s.sessionLabel);
      const model = s.model ? anonymizeText(s.model) : 'unknown';
      const hit = s.overallHitRatePct !== null ? `${s.overallHitRatePct}%` : 'N/A';
      lines.push(
        `| \`${escapeMdCell(label)}\` | ${escapeMdCell(String(s.agent).toUpperCase())} | \`${escapeMdCell(model)}\` | ` +
        `${hit} | ${s.cliffCount} | ${s.downgradeCount} | ${s.subagentCount} | ${s.hiddenSubagentTaxTokensPct}% | ${formatUsd(s.estimatedExtraUsd)} |`
      );
    }
    lines.push('');
  }

  lines.push(`<sub>${summary.pricingNote || PRICING_NOTE} Generated by ctx-surgeon v0.3.0 (github.com/xudukongju/ctx-surgeon).</sub>`);
  lines.push('');
  return lines.join('\n');
}
