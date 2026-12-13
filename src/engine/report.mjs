/**
 * Anonymized Single-File Shareable HTML Autopsy Card Generator.
 *
 * Security & privacy invariants:
 * - 100% offline: zero external fonts, stylesheets, images, or CDN requests.
 * - Zero `<script>` tags: pure HTML + CSS + inline static SVG (XSS-immune).
 * - Every interpolated field passes through strict HTML entity escaping.
 * - In default anonymized mode (`anonymize: true`), raw conversation text,
 *   code snippets, and unredacted tool output previews are NEVER exported.
 */

import path from 'node:path';
import { formatTokens, formatBytes } from '../utils/tokens.mjs';
import { escapeHtml, anonymizePath, anonymizeText, redactSecrets } from '../utils/redact.mjs';
import { formatGapDuration, PRICING_NOTE, GRANULARITY_NOTE } from './cache.mjs';

const REPORT_VERSION = '0.3.0';

function shortCauseTag(cause) {
  switch (cause) {
    case 'COMPACTION_RESET': return 'Compaction';
    case 'MODEL_SWITCH': return 'Model Switch';
    case 'TTL_SILENT_DOWNGRADE_1H_TO_5M': return 'TTL 1h→5m';
    case 'TTL_GAP_1H': return 'TTL >1h';
    case 'TTL_GAP_5M': return 'TTL >5m';
    case 'UNEXPLAINED_PREFIX_BREAK': return 'Prefix Break';
    default: return 'Cliff';
  }
}

function causeBadgeClass(cause) {
  if (cause === 'UNEXPLAINED_PREFIX_BREAK' || cause === 'MODEL_SWITCH' || cause === 'TTL_SILENT_DOWNGRADE_1H_TO_5M') {
    return 'badge-danger';
  }
  if (cause === 'TTL_GAP_5M' || cause === 'TTL_GAP_1H') return 'badge-warn';
  return 'badge-neutral';
}

function formatUsd(val) {
  if (typeof val !== 'number' || !Number.isFinite(val)) return '—';
  if (val < 0.01) return `$${val.toFixed(4)}`;
  return `$${val.toFixed(2)}`;
}

function anonymizeSessionTitle(session, anonymize) {
  const rawName = path.basename(session.filePath || session.sessionId || 'session.jsonl');
  if (!anonymize) {
    return redactSecrets(rawName);
  }
  if (session.demo) {
    return 'demo-session · orders-n-plus-one';
  }
  const idStr = String(session.sessionId || rawName).replace(/[^A-Za-z0-9_-]/g, '');
  const suffix = idStr.length >= 6 ? idStr.slice(-6) : 'redacted';
  return `${session.agent || 'agent'}-session-••••${suffix}`;
}

function formatTargetFileLabel(filePaths, opts) {
  if (!Array.isArray(filePaths) || filePaths.length === 0) return '—';
  const raw = filePaths[0];
  if (!opts.anonymize) return redactSecrets(raw);
  const anon = anonymizePath(raw, { cwd: opts.cwd, compact: true });
  // Keep only relative/compact tail so org/user segments never leak
  if (anon.startsWith('~/workspace/')) {
    const rel = anon.slice('~/workspace/'.length);
    const parts = rel.split('/');
    return parts.length > 3 ? `…/${parts.slice(-2).join('/')}` : rel;
  }
  const parts = anon.split('/').filter(Boolean);
  return parts.length > 2 ? `…/${parts.slice(-2).join('/')}` : anon;
}

/**
 * Build the inline static SVG Prompt-Cache Hit Rate Timeline chart.
 */
function renderCacheTimelineSvg(cacheAutopsy) {
  const turns = Array.isArray(cacheAutopsy?.turns) ? cacheAutopsy.turns : [];
  if (turns.length === 0) {
    return `
      <div class="empty-chart">
        <div class="empty-chart-title">No per-turn prompt-cache usage telemetry in this session</div>
        <div class="empty-chart-sub">Context bloat breakdown is shown below from full JSONL event parsing.</div>
      </div>`;
  }

  const W = 944;
  const H = 224;
  const padL = 46;
  const padR = 24;
  const padT = 30;
  const padB = 34;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;

  const n = turns.length;
  const xAt = (idx) => (n === 1 ? padL + plotW / 2 : padL + (idx / (n - 1)) * plotW);
  const yAt = (pct) => padT + plotH - (Math.max(0, Math.min(100, pct)) / 100) * plotH;

  const points = turns.map((t, idx) => ({
    x: Number(xAt(idx).toFixed(1)),
    y: Number(yAt(t.hitRatePct).toFixed(1)),
    turn: t
  }));

  const lineCoords = points.map((p) => `${p.x},${p.y}`).join(' ');
  const areaCoords = `${points[0].x},${padT + plotH} ${lineCoords} ${points[points.length - 1].x},${padT + plotH}`;

  // Horizontal gridlines at 0%, 50%, 100%
  const gridLines = [0, 50, 100].map((val) => {
    const y = yAt(val).toFixed(1);
    return `
      <line x1="${padL}" y1="${y}" x2="${W - padR}" y2="${y}" stroke="#E5E5E0" stroke-width="1" stroke-dasharray="${val === 0 ? '' : '3 4'}" />
      <text x="${padL - 10}" y="${Number(y) + 4}" text-anchor="end" font-size="10" fill="#8C8C84" font-family="ui-monospace, SFMono-Regular, Menlo, monospace">${val}%</text>`;
  }).join('');

  // X-axis ticks (max ~12 labels)
  const step = Math.max(1, Math.ceil(n / 12));
  const xTicks = points
    .filter((_p, i) => i === 0 || i === n - 1 || i % step === 0)
    .map((p) => `<text x="${p.x}" y="${H - 10}" text-anchor="middle" font-size="10" fill="#8C8C84" font-family="ui-monospace, SFMono-Regular, Menlo, monospace">T${escapeHtml(p.turn.turnIndex)}</text>`)
    .join('');

  // Cliff vertical dashed markers with non-overlapping label offset
  let lastLabelX = -100;
  const cliffMarkers = points
    .filter((p) => p.turn.isCliff)
    .map((p, idx) => {
      const tag = shortCauseTag(p.turn.cliffCause);
      let labelY = padT - 10;
      if (Math.abs(p.x - lastLabelX) < 76) {
        labelY = idx % 2 === 0 ? padT - 10 : padT + 14;
      }
      lastLabelX = p.x;
      const anchor = p.x > W - 90 ? 'end' : (p.x < padL + 60 ? 'start' : 'middle');
      return `
        <line x1="${p.x}" y1="${padT}" x2="${p.x}" y2="${padT + plotH}" stroke="#DC2626" stroke-width="1.25" stroke-dasharray="3 3" opacity="0.85" />
        <text x="${p.x}" y="${labelY}" text-anchor="${anchor}" font-size="10" font-weight="600" fill="#DC2626" font-family="-apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif">${escapeHtml(tag)}</text>`;
    }).join('');

  // Turn dots (larger coral ring for cliffs, crisp teal dot for healthy turns)
  const dots = points.map((p) => {
    const title = `T${p.turn.turnIndex} · Hit ${p.turn.hitRatePct}% · Cache Read ${formatTokens(p.turn.cacheRead)} / Total ${formatTokens(p.turn.totalInput)}${p.turn.isCliff ? ` · ${shortCauseTag(p.turn.cliffCause)}` : ''}`;
    if (p.turn.isCliff) {
      return `
        <g>
          <title>${escapeHtml(title)}</title>
          <circle cx="${p.x}" cy="${p.y}" r="5.5" fill="#FFFFFF" stroke="#DC2626" stroke-width="2.2" />
        </g>`;
    }
    const r = n > 40 ? 2.2 : 3.4;
    return `
      <g>
        <title>${escapeHtml(title)}</title>
        <circle cx="${p.x}" cy="${p.y}" r="${r}" fill="#0F766E" />
      </g>`;
  }).join('');

  return `
    <svg viewBox="0 0 ${W} ${H}" width="100%" height="224" role="img" aria-label="Prompt-cache hit rate timeline across turns" xmlns="http://www.w3.org/2000/svg">
      <defs>
        <linearGradient id="hitAreaGrad" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stop-color="#0F766E" stop-opacity="0.16" />
          <stop offset="100%" stop-color="#0F766E" stop-opacity="0.01" />
        </linearGradient>
      </defs>
      ${gridLines}
      ${cliffMarkers}
      ${n > 1 ? `<polygon points="${areaCoords}" fill="url(#hitAreaGrad)" />` : ''}
      ${n > 1 ? `<polyline points="${lineCoords}" fill="none" stroke="#0F766E" stroke-width="2.2" stroke-linejoin="round" stroke-linecap="round" />` : ''}
      ${dots}
      ${xTicks}
    </svg>`;
}

/**
 * Build the compact SVG Context Composition / Bloat Strip.
 */
function renderBloatStripSvg(report) {
  const segs = Array.isArray(report.timeline) ? report.timeline : [];
  if (segs.length === 0) return '';
  const totalTok = segs.reduce((s, x) => s + (x.tokens || 0), 0) || 1;
  const W = 944;
  const H = 26;
  let x = 0;

  const rects = segs.map((seg) => {
    const w = Math.max(2, (seg.tokens / totalTok) * W);
    const flags = Array.isArray(seg.flags) ? seg.flags : [];
    const isGiant = flags.includes('giant_tool_output');
    const isRepeated = flags.includes('repeated_read');
    let fill = '#D1D5DB';
    if (isGiant) fill = '#DC2626';
    else if (isRepeated) fill = '#D97706';
    else if (seg.kind === 'tool_output') fill = '#94A3B8';
    else if (seg.kind === 'assistant') fill = '#0F766E';
    else if (seg.kind === 'user') fill = '#1E293B';
    else if (seg.kind === 'thinking') fill = '#A3A3A3';
    else if (seg.kind === 'compaction') fill = '#6366F1';
    const rect = `<rect x="${x.toFixed(1)}" y="0" width="${Math.max(1, w - 1).toFixed(1)}" height="${H}" rx="2" fill="${fill}"><title>${escapeHtml(`${seg.kind} · ${formatTokens(seg.tokens)}${isGiant ? ' · Giant Bloat' : ''}${isRepeated ? ' · Repeated Read' : ''}`)}</title></rect>`;
    x += w;
    return rect;
  }).join('');

  return `
    <div class="strip-wrap">
      <div class="strip-header">
        <span class="strip-title">Context Composition Strip</span>
        <div class="strip-legend">
          <span><i class="swatch" style="background:#DC2626"></i>Giant Bloat</span>
          <span><i class="swatch" style="background:#D97706"></i>Repeated Read</span>
          <span><i class="swatch" style="background:#94A3B8"></i>Tool Output</span>
          <span><i class="swatch" style="background:#0F766E"></i>Assistant</span>
        </div>
      </div>
      <svg viewBox="0 0 ${W} ${H}" width="100%" height="${H}" role="img" aria-label="Context composition flame strip" xmlns="http://www.w3.org/2000/svg">
        <rect x="0" y="0" width="${W}" height="${H}" rx="4" fill="#F4F3EE" />
        ${rects}
      </svg>
    </div>`;
}

function anonymizeAgentId(rawId, isDemo, anonymize) {
  const cleaned = redactSecrets(String(rawId || 'subagent')).replace(/[^A-Za-z0-9._-]/g, '');
  if (!anonymize || isDemo) return cleaned || 'subagent';
  if (cleaned.length <= 8) return `sub-${cleaned}`;
  return `sub-••••${cleaned.slice(-6)}`;
}

function renderDualTtlBarHtml(dualTtl) {
  if (!dualTtl || !dualTtl.hasDualTtlData) return '';
  const items = [
    `<div class="ttl-item"><span class="ttl-key">5m Writes</span><span class="mono strong">${escapeHtml(formatTokens(dualTtl.total5mWriteTokens || 0))}</span>${dualTtl.estimated5mWriteCostUsd !== null ? `<span class="muted mono">(${escapeHtml(formatUsd(dualTtl.estimated5mWriteCostUsd))})</span>` : ''}</div>`,
    `<div class="ttl-item"><span class="ttl-key">1h Writes</span><span class="mono strong">${escapeHtml(formatTokens(dualTtl.total1hWriteTokens || 0))}</span>${dualTtl.estimated1hWriteCostUsd !== null ? `<span class="muted mono">(${escapeHtml(formatUsd(dualTtl.estimated1hWriteCostUsd))})</span>` : ''}</div>`
  ];
  if (dualTtl.estimated1hPremiumVs5mUsd !== null && dualTtl.total1hWriteTokens > 0) {
    items.push(`<div class="ttl-item"><span class="ttl-key">1h Premium</span><span class="mono">${escapeHtml(formatUsd(dualTtl.estimated1hPremiumVs5mUsd))}</span></div>`);
  }
  if (dualTtl.downgradeCount > 0) {
    const waste = dualTtl.estimatedDowngradeWasteUsd !== null ? ` · ~${formatUsd(dualTtl.estimatedDowngradeWasteUsd)} waste` : '';
    items.push(`<div class="ttl-item"><span class="badge badge-danger">1h → 5m Silent Downgrade ×${escapeHtml(dualTtl.downgradeCount)}${escapeHtml(waste)}</span></div>`);
  } else {
    items.push(`<div class="ttl-item"><span class="badge badge-neutral">No 1h → 5m Downgrade</span></div>`);
  }
  return `<div class="ttl-bar" aria-label="Dual-TTL ephemeral cache write breakdown">${items.join('')}</div>`;
}

function renderSubagentTreeSectionHtml(subTree, meta, isDemo, anonymize) {
  if (!subTree || !subTree.hasSubagents) return '';
  const totals = subTree.totals || {};
  const taxCostPart = totals.hiddenSubagentTaxCostPct !== null
    ? ` · ${totals.hiddenSubagentTaxCostPct}% est. ref USD`
    : '';
  const metaSummary = `${subTree.subagentCount} subagent(s) · Hidden Subagent Tax ${totals.hiddenSubagentTaxTokensPct}% tokens${taxCostPart}`;

  const alertsHtml = Array.isArray(subTree.alerts) && subTree.alerts.length > 0
    ? `<div class="alert-stack">${subTree.alerts.map((a) => {
        const cls = a.severity === 'high' ? 'badge-danger' : 'badge-warn';
        const safeMsg = anonymize ? anonymizeText(a.message, { cwd: meta.cwd }) : redactSecrets(a.message);
        const maskedMsg = (!isDemo && anonymize && a.agentId)
          ? safeMsg.split(a.agentId).join(anonymizeAgentId(a.agentId, isDemo, anonymize))
          : safeMsg;
        return `<div class="alert-row"><span class="badge ${cls}">${escapeHtml(a.code)}</span><span class="alert-text">${escapeHtml(maskedMsg)}</span></div>`;
      }).join('')}</div>`
    : '';

  const root = subTree.root;
  const rows = [
    `<tr class="tree-root-row">
      <td class="mono strong nowrap">${escapeHtml(anonymizeSessionTitle({ ...meta, demo: isDemo }, anonymize))}</td>
      <td><span class="badge badge-neutral">Root</span></td>
      <td class="mono nowrap">${escapeHtml(root.model || 'unknown')}</td>
      <td class="mono num nowrap">${escapeHtml(root.turnCount)}</td>
      <td class="mono num strong nowrap">${escapeHtml(formatTokens(root.totalTokens))}</td>
      <td class="mono num nowrap">${root.overallHitRatePct !== null ? `${escapeHtml(root.overallHitRatePct)}%` : 'N/A'}</td>
      <td class="mono num nowrap">${escapeHtml(formatUsd(root.estimatedCostUsd))}</td>
      <td class="muted nowrap">—</td>
    </tr>`,
    ...subTree.children.slice(0, 20).map((c) => {
      const label = anonymizeAgentId(c.agentId, isDemo, anonymize);
      const flags = c.alerts.length > 0
        ? c.alerts.map((code) => `<span class="badge ${code === 'SUBAGENT_MODEL_DRIFT' ? 'badge-danger' : 'badge-warn'}">${escapeHtml(code.replace(/^SUBAGENT_/, ''))}</span>`).join(' ')
        : '<span class="muted">—</span>';
      return `<tr>
        <td class="mono nowrap"><span class="tree-branch">└</span> ${escapeHtml(label)}</td>
        <td><span class="badge badge-neutral">Subagent</span></td>
        <td class="mono nowrap">${escapeHtml(c.model || 'unknown')}</td>
        <td class="mono num nowrap">${escapeHtml(c.turnCount)}</td>
        <td class="mono num nowrap">${escapeHtml(formatTokens(c.totalTokens))}</td>
        <td class="mono num nowrap">${c.overallHitRatePct !== null ? `${escapeHtml(c.overallHitRatePct)}%` : 'N/A'}</td>
        <td class="mono num nowrap">${escapeHtml(formatUsd(c.estimatedCostUsd))}</td>
        <td class="nowrap">${flags}</td>
      </tr>`;
    })
  ].join('');

  return `
      <section class="section">
        <div class="section-head">
          <h2>Subagent Cost &amp; Cache Tree</h2>
          <span class="section-meta">${escapeHtml(metaSummary)}</span>
        </div>
        ${alertsHtml}
        <table>
          <thead>
            <tr>
              <th>Node</th>
              <th>Role</th>
              <th>Model</th>
              <th class="num">Turns</th>
              <th class="num">Tokens</th>
              <th class="num">Cache Hit</th>
              <th class="num">Est. Ref USD</th>
              <th>Alerts</th>
            </tr>
          </thead>
          <tbody>
            ${rows}
          </tbody>
        </table>
      </section>`;
}

/**
 * Generate a self-contained, offline, script-free HTML Autopsy Card from an analyzed session report.
 *
 * @param {object} report - Output of `analyzeSession()` or `buildDemoReport()`
 * @param {{ anonymize?: boolean, generatedAt?: string }} [options]
 */
export function generateHtmlReport(report, options = {}) {
  const anonymize = options.anonymize !== false;
  const meta = report.meta || report.session || {};
  const capabilities = report.capabilities || meta.capabilities || {};
  const totals = report.totals || {};
  const bloat = report.bloat || {};
  const cache = report.cacheAutopsy || { hasUsageData: false, turnCount: 0, totals: {}, dualTtl: null, cliffs: [], summary: {} };
  const dualTtl = cache.dualTtl || null;
  const subTree = report.subagentTree || null;
  const generatedAt = options.generatedAt || new Date().toISOString().slice(0, 10);

  const isDemo = Boolean(capabilities.demo || String(meta.filePath || '').startsWith('demo://'));
  const agentBadge = String(meta.agent || 'session').toUpperCase();
  const titleLabel = anonymizeSessionTitle({ ...meta, demo: isDemo }, anonymize);
  const modelLabel = meta.model ? redactSecrets(String(meta.model)) : 'unknown-model';
  const cwdLabel = meta.cwd
    ? (anonymize ? anonymizePath(meta.cwd, { cwd: meta.cwd }) : redactSecrets(meta.cwd))
    : null;
  const fileSizeLabel = formatBytes(meta.fileSize || 0);

  const totalTokens = totals.tokens ?? 0;
  const hitRateDisplay = cache.hasUsageData && typeof cache.totals?.overallHitRatePct === 'number'
    ? `${cache.totals.overallHitRatePct.toFixed(1)}%`
    : 'N/A';
  const hitRateSub = cache.hasUsageData
    ? `${formatTokens(cache.totals.cacheRead || 0)} read / ${formatTokens(cache.totals.totalInput || 0)} input`
    : 'No cache telemetry in log';

  const cliffCount = cache.summary?.cliffCount ?? (cache.cliffs?.length || 0);
  const extraTokens = cache.summary?.totalExtraTokens || 0;
  const extraUsd = cache.summary?.totalEstimatedExtraUsd ?? null;
  const cliffSub = cliffCount > 0
    ? `${formatTokens(extraTokens)} extra${extraUsd !== null ? ` · ~${formatUsd(extraUsd)} ref` : ''}`
    : (cache.hasUsageData ? 'Zero prefix collapses' : `${(bloat.cliffs || []).length} context spikes`);

  const readOnly = capabilities.forkTrim === false;
  const bloatTokens = readOnly ? (totals.bloatTokens || 0) : (totals.recommendedSavings || 0);
  const bloatPct = readOnly ? (totals.bloatPct || 0) : (totals.recommendedSavingsPct || 0);
  const bloatLabel = readOnly ? 'Detected Bloat' : 'Recoverable Bloat';
  const bloatValue = bloatTokens > 0 ? `${readOnly ? '' : '-'}${formatTokens(bloatTokens)}` : '0t';
  const bloatSub = bloatTokens > 0
    ? `${bloatPct}% of ${formatTokens(totalTokens)}${readOnly ? ' (read-only audit)' : ''}`
    : 'No oversized targets';

  const contextSub = `${totals.toolOutputSharePct ?? 0}% tool output · ${meta.eventCount ?? 0} events`;

  // Cache cliff rows
  const cliffs = Array.isArray(cache.cliffs) ? cache.cliffs : [];
  const cliffRowsHtml = cliffs.length === 0
    ? `<tr><td colspan="6" class="empty-cell">${cache.hasUsageData ? 'No prompt-cache cliffs detected across ' + escapeHtml(cache.turnCount) + ' turns.' : 'No per-turn prompt-cache usage records found in this session log.'}</td></tr>`
    : cliffs.slice(0, 12).map((c) => {
        const causeCls = causeBadgeClass(c.cause);
        const dropText = `${c.prevHitRatePct.toFixed(1)}% \u2192 ${c.hitRatePct.toFixed(1)}%`;
        const extraText = formatTokens(c.extraUncachedTokens || 0);
        const usdText = formatUsd(c.estimatedExtraUsd);
        let detail;
        if (c.cause === 'MODEL_SWITCH') {
          detail = `${c.prevModel || '?'} \u2192 ${c.model || '?'}`;
        } else if (c.cause === 'TTL_SILENT_DOWNGRADE_1H_TO_5M') {
          const ev = c.ttlEvidence || {};
          const fromT = ev.prior1hTurnIndex ? `1h T${ev.prior1hTurnIndex}` : '1h';
          const toT = ev.downgradeTurnIndex ? `5m T${ev.downgradeTurnIndex}` : '5m';
          detail = `${fromT} \u2192 ${toT} · idle ${formatGapDuration(c.gapSec)}`;
        } else if (c.cause === 'TTL_GAP_5M') {
          detail = `idle ${formatGapDuration(c.gapSec)} (>5m TTL)`;
        } else if (c.cause === 'TTL_GAP_1H') {
          detail = `idle ${formatGapDuration(c.gapSec)} (>1h TTL)`;
        } else if (c.cause === 'COMPACTION_RESET') {
          detail = 'compaction boundary';
        } else {
          detail = c.gapSec !== null && c.gapSec !== undefined
            ? `same model · idle ${formatGapDuration(c.gapSec)}`
            : 'same model · no compaction';
        }
        return `
          <tr>
            <td class="mono">T${escapeHtml(c.turnIndex)}${c.lineNumber ? `<span class="muted"> · L${escapeHtml(c.lineNumber)}</span>` : ''}</td>
            <td><span class="badge ${causeCls}">${escapeHtml(c.causeLabel || c.cause)}</span></td>
            <td class="mono">${escapeHtml(dropText)}</td>
            <td class="mono muted">${escapeHtml(detail)}</td>
            <td class="mono num">${escapeHtml(extraText)}</td>
            <td class="mono num">${escapeHtml(usdText)}</td>
          </tr>`;
      }).join('');

  // Top bloated tool outputs (strictly metadata + anonymized file label when anonymize=true, NO raw output text)
  const giantList = Array.isArray(bloat.giantToolOutputs) ? bloat.giantToolOutputs : [];
  const bloatItems = giantList.slice(0, 8);
  const repeatedFiles = Array.isArray(bloat.repeatedFileReads) ? bloat.repeatedFileReads.slice(0, 5) : [];

  const bloatRowsHtml = bloatItems.length === 0
    ? `<tr><td colspan="5" class="empty-cell">No giant tool outputs exceeded the bloat threshold.</td></tr>`
    : bloatItems.map((b) => {
        const fileLbl = formatTargetFileLabel(b.filePaths, { anonymize, cwd: meta.cwd });
        const sharePct = totalTokens > 0 ? ((b.tokens / totalTokens) * 100).toFixed(1) : '0.0';
        const secondary = (!anonymize && b.preview)
          ? `<div class="cell-sub">${escapeHtml(anonymizeText(b.preview, { cwd: meta.cwd }).slice(0, 96))}</div>`
          : '';
        return `
          <tr>
            <td class="mono muted">${escapeHtml(b.id)}</td>
            <td><span class="tool-name">${escapeHtml(b.toolName || 'tool_output')}</span>${secondary}</td>
            <td class="mono muted">${escapeHtml(fileLbl)}</td>
            <td><span class="badge badge-danger">Giant Output</span></td>
            <td class="mono num strong">${escapeHtml(formatTokens(b.tokens))} <span class="muted">(${escapeHtml(sharePct)}%)</span></td>
          </tr>`;
      }).join('');

  const repeatedSectionHtml = repeatedFiles.length === 0
    ? ''
    : `
      <section class="section">
        <div class="section-head">
          <h2>Repeated File Reads</h2>
          <span class="section-meta">${escapeHtml(repeatedFiles.length)} file(s) re-read multiple times</span>
        </div>
        <div class="repeat-chips">
          ${repeatedFiles.map((r) => {
            const label = formatTargetFileLabel([r.filePath], { anonymize, cwd: meta.cwd });
            return `<div class="repeat-chip"><span class="mono">${escapeHtml(label)}</span><span class="repeat-stat">${escapeHtml(r.readCount)}x · ${escapeHtml(formatTokens(r.wastedTokens))} wasted</span></div>`;
          }).join('')}
        </div>
      </section>`;

  const privacyBadge = anonymize ? 'Anonymized · No Prose Exported' : 'Unanonymized · Secrets Redacted';

  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>ctx-surgeon Autopsy Card — ${escapeHtml(titleLabel)}</title>
<style>
  *, *::before, *::after { box-sizing: border-box; }
  html, body {
    margin: 0;
    padding: 0;
    background: #FAF9F6;
    color: #18181B;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Inter, Roboto, Helvetica, Arial, sans-serif;
    -webkit-font-smoothing: antialiased;
    line-height: 1.5;
  }
  .page {
    max-width: 1024px;
    margin: 32px auto;
    padding: 0 24px 40px;
  }
  .card {
    background: #FFFFFF;
    border: 1px solid #E5E5E0;
    border-radius: 14px;
    box-shadow: 0 1px 3px rgba(24, 24, 27, 0.04), 0 8px 24px rgba(24, 24, 27, 0.03);
    overflow: hidden;
  }
  .masthead {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 20px;
    padding: 26px 32px 22px;
    border-bottom: 1px solid #ECECE7;
  }
  .brand-row {
    display: flex;
    align-items: center;
    gap: 10px;
    margin-bottom: 6px;
  }
  .brand-mark {
    width: 24px;
    height: 24px;
    border-radius: 6px;
    background: #0F766E;
    color: #FFFFFF;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    font-weight: 700;
    font-size: 12px;
    letter-spacing: -0.02em;
  }
  .brand-name {
    font-size: 13px;
    font-weight: 700;
    letter-spacing: 0.02em;
    color: #0F766E;
    text-transform: uppercase;
  }
  h1 {
    margin: 0;
    font-size: 22px;
    font-weight: 700;
    letter-spacing: -0.02em;
    color: #18181B;
  }
  .meta-line {
    margin-top: 6px;
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
    font-size: 12.5px;
    color: #6B6B65;
  }
  .pill {
    display: inline-flex;
    align-items: center;
    padding: 2px 9px;
    border-radius: 999px;
    font-size: 11px;
    font-weight: 600;
    letter-spacing: 0.03em;
    background: #F4F3EE;
    color: #3F3F3B;
    border: 1px solid #E5E5E0;
  }
  .pill-agent {
    background: #ECFAF7;
    color: #0F766E;
    border-color: #BFEAE1;
  }
  .pill-privacy {
    background: #FAF9F6;
    color: #52524C;
  }
  .masthead-right {
    text-align: right;
    flex-shrink: 0;
  }
  .date-label {
    font-size: 12px;
    color: #8C8C84;
    font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  }
  .kpi-grid {
    display: grid;
    grid-template-columns: repeat(4, minmax(0, 1fr));
    border-bottom: 1px solid #ECECE7;
  }
  .kpi {
    padding: 20px 24px;
    border-right: 1px solid #ECECE7;
  }
  .kpi:last-child { border-right: none; }
  .kpi-label {
    font-size: 11px;
    font-weight: 600;
    letter-spacing: 0.06em;
    text-transform: uppercase;
    color: #8C8C84;
    margin-bottom: 6px;
  }
  .kpi-val {
    font-size: 26px;
    font-weight: 700;
    letter-spacing: -0.025em;
    font-variant-numeric: tabular-nums;
    font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    color: #18181B;
  }
  .kpi-val.teal { color: #0F766E; }
  .kpi-val.danger { color: #DC2626; }
  .kpi-sub {
    margin-top: 4px;
    font-size: 12px;
    color: #6B6B65;
  }
  .section {
    padding: 24px 32px;
    border-bottom: 1px solid #ECECE7;
  }
  .section:last-of-type { border-bottom: none; }
  .section-head {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: 12px;
    margin-bottom: 14px;
  }
  h2 {
    margin: 0;
    font-size: 14.5px;
    font-weight: 700;
    letter-spacing: -0.01em;
    color: #18181B;
  }
  .section-meta {
    font-size: 12px;
    color: #8C8C84;
  }
  .chart-frame {
    background: #FCFBF9;
    border: 1px solid #ECECE7;
    border-radius: 10px;
    padding: 14px 16px 10px;
  }
  .strip-wrap {
    margin-top: 16px;
  }
  .strip-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    margin-bottom: 8px;
    font-size: 12px;
    color: #6B6B65;
  }
  .strip-title {
    font-weight: 600;
    color: #3F3F3B;
  }
  .strip-legend {
    display: flex;
    align-items: center;
    gap: 14px;
    font-size: 11.5px;
  }
  .swatch {
    display: inline-block;
    width: 8px;
    height: 8px;
    border-radius: 2px;
    margin-right: 5px;
    vertical-align: middle;
  }
  .empty-chart {
    padding: 28px 16px;
    text-align: center;
  }
  .empty-chart-title {
    font-size: 13.5px;
    font-weight: 600;
    color: #3F3F3B;
  }
  .empty-chart-sub {
    margin-top: 4px;
    font-size: 12px;
    color: #8C8C84;
  }
  table {
    width: 100%;
    border-collapse: collapse;
    font-size: 13px;
  }
  th {
    text-align: left;
    font-size: 11px;
    font-weight: 600;
    text-transform: uppercase;
    letter-spacing: 0.05em;
    color: #8C8C84;
    padding: 8px 10px 10px;
    border-bottom: 1px solid #E5E5E0;
  }
  th.num, td.num { text-align: right; }
  td {
    padding: 11px 10px;
    border-bottom: 1px solid #F2F1EC;
    vertical-align: middle;
  }
  tr:last-child td { border-bottom: none; }
  .mono {
    font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    font-variant-numeric: tabular-nums;
    font-size: 12.2px;
  }
  .muted { color: #787870; }
  .strong { font-weight: 600; color: #18181B; }
  .tool-name { font-weight: 600; color: #18181B; }
  .cell-sub {
    margin-top: 2px;
    font-size: 11.5px;
    color: #787870;
    word-break: break-word;
  }
  .badge {
    display: inline-block;
    padding: 2px 8px;
    border-radius: 999px;
    font-size: 11px;
    font-weight: 600;
    letter-spacing: 0.01em;
    white-space: nowrap;
  }
  .badge-danger {
    background: #FEF2F2;
    color: #DC2626;
    border: 1px solid #FECACA;
  }
  .badge-warn {
    background: #FFFBEB;
    color: #B45309;
    border: 1px solid #FDE68A;
  }
  .badge-neutral {
    background: #F4F3EE;
    color: #3F3F3B;
    border: 1px solid #E5E5E0;
  }
  .empty-cell {
    text-align: center;
    color: #8C8C84;
    padding: 18px 10px;
  }
  .repeat-chips {
    display: flex;
    flex-wrap: wrap;
    gap: 10px;
  }
  .repeat-chip {
    display: inline-flex;
    align-items: center;
    gap: 10px;
    padding: 7px 12px;
    background: #FAF9F6;
    border: 1px solid #E5E5E0;
    border-radius: 8px;
    font-size: 12px;
  }
  .repeat-stat {
    color: #B45309;
    font-weight: 600;
    font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  }
  .ttl-bar {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 14px;
    padding: 10px 14px;
    margin-bottom: 14px;
    background: #FAF9F6;
    border: 1px solid #ECECE7;
    border-radius: 10px;
    font-size: 12px;
  }
  .ttl-item {
    display: inline-flex;
    align-items: center;
    gap: 6px;
  }
  .ttl-key {
    font-size: 11px;
    font-weight: 600;
    text-transform: uppercase;
    letter-spacing: 0.04em;
    color: #8C8C84;
  }
  .alert-stack {
    display: flex;
    flex-direction: column;
    gap: 8px;
    margin-bottom: 14px;
  }
  .alert-row {
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 9px 12px;
    background: #FAF9F6;
    border: 1px solid #ECECE7;
    border-radius: 8px;
    font-size: 12.5px;
    color: #3F3F3B;
  }
  .alert-text {
    flex: 1;
    min-width: 0;
  }
  .tree-root-row td {
    background: #FCFBF9;
  }
  .tree-branch {
    color: #A1A19A;
    margin-right: 4px;
  }
  .nowrap {
    white-space: nowrap;
  }
  .footer {
    padding: 16px 32px;
    background: #FAF9F6;
    border-top: 1px solid #ECECE7;
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    font-size: 11.5px;
    color: #787870;
  }
  .footer-note {
    max-width: 620px;
  }
  .footer-brand {
    font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    color: #52524C;
  }
  @media (max-width: 760px) {
    .kpi-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
    .kpi { border-bottom: 1px solid #ECECE7; }
    .masthead, .section, .footer { padding-left: 18px; padding-right: 18px; }
  }
</style>
</head>
<body>
  <main class="page">
    <article class="card">
      <header class="masthead">
        <div>
          <div class="brand-row">
            <span class="brand-mark">CS</span>
            <span class="brand-name">ctx-surgeon · Session Autopsy Card</span>
          </div>
          <h1>${escapeHtml(titleLabel)}</h1>
          <div class="meta-line">
            <span class="pill pill-agent">${escapeHtml(agentBadge)}</span>
            <span class="mono">${escapeHtml(modelLabel)}</span>
            ${meta.contextWindow ? `<span>·</span><span class="mono">${escapeHtml(formatTokens(meta.contextWindow))} ctx</span>` : ''}
            <span>·</span>
            <span class="mono">${escapeHtml(fileSizeLabel)}</span>
            ${cwdLabel ? `<span>·</span><span class="mono">${escapeHtml(cwdLabel)}</span>` : ''}
          </div>
        </div>
        <div class="masthead-right">
          <div class="pill pill-privacy">${escapeHtml(privacyBadge)}</div>
          <div class="date-label" style="margin-top:8px;">${escapeHtml(generatedAt)}</div>
        </div>
      </header>

      <section class="kpi-grid" aria-label="Headline Metrics">
        <div class="kpi">
          <div class="kpi-label">Context Size</div>
          <div class="kpi-val">${escapeHtml(formatTokens(totalTokens))}</div>
          <div class="kpi-sub">${escapeHtml(contextSub)}</div>
        </div>
        <div class="kpi">
          <div class="kpi-label">Cache Hit Rate</div>
          <div class="kpi-val teal">${escapeHtml(hitRateDisplay)}</div>
          <div class="kpi-sub">${escapeHtml(hitRateSub)}</div>
        </div>
        <div class="kpi">
          <div class="kpi-label">Cache Cliffs</div>
          <div class="kpi-val ${cliffCount > 0 ? 'danger' : ''}">${escapeHtml(cliffCount)}</div>
          <div class="kpi-sub">${escapeHtml(cliffSub)}</div>
        </div>
        <div class="kpi">
          <div class="kpi-label">${escapeHtml(bloatLabel)}</div>
          <div class="kpi-val teal">${escapeHtml(bloatValue)}</div>
          <div class="kpi-sub">${escapeHtml(bloatSub)}</div>
        </div>
      </section>

      <section class="section">
        <div class="section-head">
          <h2>Prompt-Cache Hit Rate &amp; Context Composition</h2>
          <span class="section-meta">${cache.hasUsageData ? `${escapeHtml(cache.turnCount)} turns · peak cache ${escapeHtml(formatTokens(cache.totals?.peakCacheRead || 0))}` : 'Static event X-Ray'}</span>
        </div>
        <div class="chart-frame">
          ${renderCacheTimelineSvg(cache)}
        </div>
        ${renderBloatStripSvg(report)}
      </section>

      <section class="section">
        <div class="section-head">
          <h2>Prompt-Cache Cliff Attribution</h2>
          <span class="section-meta">${cliffCount > 0 ? `${escapeHtml(cliffCount)} cliff(s) · ${escapeHtml(formatTokens(extraTokens))} reprocessed · T# = usage record` : 'Evidence-only root cause · T# = usage record'}</span>
        </div>
        ${renderDualTtlBarHtml(dualTtl)}
        <table>
          <thead>
            <tr>
              <th>Turn</th>
              <th>Cause</th>
              <th>Hit Rate Drop</th>
              <th>Evidence</th>
              <th class="num">Extra Tokens</th>
              <th class="num">Est. Ref USD</th>
            </tr>
          </thead>
          <tbody>
            ${cliffRowsHtml}
          </tbody>
        </table>
      </section>

      ${renderSubagentTreeSectionHtml(subTree, meta, isDemo, anonymize)}

      <section class="section">
        <div class="section-head">
          <h2>Top Bloated Tool Outputs</h2>
          <span class="section-meta">${escapeHtml(bloatItems.length)} shown · ${escapeHtml(giantList.length)} giant target(s)</span>
        </div>
        <table>
          <thead>
            <tr>
              <th>Event</th>
              <th>Tool</th>
              <th>Target File</th>
              <th>Flag</th>
              <th class="num">Tokens</th>
            </tr>
          </thead>
          <tbody>
            ${bloatRowsHtml}
          </tbody>
        </table>
      </section>

      ${repeatedSectionHtml}

      <footer class="footer">
        <div class="footer-note">${escapeHtml(PRICING_NOTE)} ${escapeHtml(GRANULARITY_NOTE)}</div>
        <div class="footer-brand">ctx-surgeon v${REPORT_VERSION} · github.com/xudukongju/ctx-surgeon</div>
      </footer>
    </article>
  </main>
</body>
</html>
`;

  return {
    html,
    stats: {
      anonymized: anonymize,
      totalTokens,
      overallHitRatePct: cache.totals?.overallHitRatePct ?? null,
      cliffCount,
      downgradeCount: dualTtl?.downgradeCount || 0,
      subagentCount: subTree?.subagentCount || 0,
      hiddenSubagentTaxTokensPct: subTree?.totals?.hiddenSubagentTaxTokensPct ?? 0,
      totalExtraTokens: extraTokens,
      totalEstimatedExtraUsd: extraUsd,
      recoverableTokens: bloatTokens,
      bytes: Buffer.byteLength(html, 'utf8')
    }
  };
}
