const state = {
  agentFilter: 'all',
  sessions: [],
  activeFile: null,
  isDemo: false,
  report: null,
  selectedIds: new Set(),
  activeTab: 'bloat',
  highlightedId: null,
  handoffTarget: 'claude',
  handoffText: '',
  preflight: null,
  preflightLoading: false,
  preflightNoHome: false,
  expandedSubagents: new Set()
};

const $ = (id) => document.getElementById(id);

function formatTokens(n) {
  const num = Number(n) || 0;
  if (num >= 1_000_000) return `${(num / 1_000_000).toFixed(2)}M`;
  if (num >= 10_000) return `${(num / 1_000).toFixed(1)}k`;
  if (num >= 1_000) return `${(num / 1_000).toFixed(2)}k`;
  return String(Math.round(num));
}

function formatBytes(bytes) {
  const b = Number(bytes) || 0;
  if (b >= 1024 * 1024) return `${(b / (1024 * 1024)).toFixed(1)} MB`;
  if (b >= 1024) return `${(b / 1024).toFixed(1)} KB`;
  return `${b} B`;
}

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function getSessionToken() {
  return document.querySelector('meta[name="ctx-surgeon-token"]')?.getAttribute('content') || '';
}

async function apiJson(url, opts = {}) {
  const { headers = {}, ...rest } = opts;
  const res = await fetch(url, {
    ...rest,
    headers: {
      'Content-Type': 'application/json',
      'X-Ctx-Surgeon-Token': getSessionToken(),
      ...headers
    }
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

/* Theme toggle */
function initTheme() {
  const urlTheme = new URLSearchParams(window.location.search).get('theme');
  const saved = (urlTheme === 'dark' || urlTheme === 'light')
    ? urlTheme
    : (localStorage.getItem('ctx-surgeon-theme') || 'light');
  applyTheme(saved);
  $('themeBtn').addEventListener('click', () => {
    const next = document.documentElement.getAttribute('data-theme') === 'dark' ? 'light' : 'dark';
    applyTheme(next);
    localStorage.setItem('ctx-surgeon-theme', next);
  });
}

function applyTheme(theme) {
  document.documentElement.setAttribute('data-theme', theme);
  $('themeBtn').textContent = theme === 'dark' ? 'Light' : 'Dark';
}

/* Load local session roster */
async function loadSessions(opts = {}) {
  const select = $('sessionSelect');
  select.innerHTML = '<option value="">Scanning…</option>';
  try {
    const data = await apiJson(`/api/sessions?agent=${encodeURIComponent(state.agentFilter)}&limit=50`);
    state.sessions = data.sessions || [];
    if (state.sessions.length === 0) {
      if (state.isDemo) {
        select.innerHTML = '<option value="demo" selected>[DEMO] orders-n-plus-one-session.jsonl · 287.5 KB</option>';
      } else {
        select.innerHTML = '<option value="">No local sessions found</option>';
        $('emptyState').classList.remove('hidden');
        $('studioView').classList.add('hidden');
      }
      return;
    }

    const optionsHtml = [
      ...(state.isDemo ? ['<option value="__demo__">[DEMO] orders-n-plus-one-session.jsonl · 287.5 KB</option>'] : []),
      ...state.sessions.map((s) => {
        const subSuffix = s.subagentCount > 0 ? ` · +${s.subagentCount} sub` : '';
        const label = `[${s.agent.toUpperCase()}] ${s.title.slice(0, 52)}${subSuffix} · ${formatBytes(s.fileSize)}`;
        return `<option value="${escapeHtml(s.filePath)}">${escapeHtml(label)}</option>`;
      })
    ];
    select.innerHTML = optionsHtml.join('');

    if (state.isDemo) {
      select.value = '__demo__';
    } else {
      const preferred = state.sessions.find((s) => s.capabilities?.forkTrim !== false) || state.sessions[0];
      const target = state.activeFile && state.sessions.some((s) => s.filePath === state.activeFile)
        ? state.activeFile
        : preferred.filePath;
      select.value = target;
      await analyzeFile(target, false, { preserveReceipt: Boolean(opts.preserveReceipt) });
    }
  } catch (err) {
    select.innerHTML = `<option value="">Error: ${escapeHtml(err.message)}</option>`;
  }
}

async function analyzeFile(filePath, isDemo = false, opts = {}) {
  state.isDemo = isDemo;
  state.activeFile = isDemo ? 'demo' : filePath;
  if (!opts.preserveReceipt) hideReceipt();

  if (isDemo) {
    const select = $('sessionSelect');
    if (!select.querySelector('option[value="__demo__"]')) {
      const opt = document.createElement('option');
      opt.value = '__demo__';
      opt.textContent = '[DEMO] orders-n-plus-one-session.jsonl · 287.5 KB';
      select.prepend(opt);
    }
    select.value = '__demo__';
  }

  try {
    const query = isDemo ? '/api/analyze?demo=1' : `/api/analyze?file=${encodeURIComponent(filePath)}`;
    const report = await apiJson(query);
    state.report = report;

    // Default-select recommended bloat targets when trim is supported
    state.selectedIds = new Set(report.capabilities.forkTrim ? (report.recommendedTrimIds || []) : []);
    state.highlightedId = null;

    $('emptyState').classList.add('hidden');
    $('studioView').classList.remove('hidden');
    renderReport();
  } catch (err) {
    showReceipt(err.message, true);
  }
}

function renderReport() {
  const r = state.report;
  if (!r) return;

  // Header identity & KPIs
  const agentBadge = $('metaAgent');
  agentBadge.textContent = r.meta.agent + (state.isDemo ? ' · demo' : '');
  agentBadge.className = `badge ${r.meta.agent === 'kiki' ? 'badge-warn' : 'badge-accent'}`;

  const matchedSession = state.sessions.find((s) => s.filePath === r.meta.filePath);
  $('metaTitle').textContent = state.isDemo
    ? 'orders-n-plus-one-session.jsonl'
    : (matchedSession?.title || r.meta.sessionId || 'Session');
  const ctxWinStr = r.meta.contextWindow ? `${formatTokens(r.meta.contextWindow)} ctx` : null;
  $('metaModel').textContent = [r.meta.model, ctxWinStr, formatBytes(r.meta.fileSize), `${r.meta.parseMs}ms`].filter(Boolean).join(' · ');

  const ca = r.cacheAutopsy;
  const subTree = r.subagentTree;
  $('kpiTotal').textContent = `${formatTokens(r.totals.tokens)}t`;
  $('kpiCacheHit').textContent = ca?.hasUsageData && typeof ca.totals?.overallHitRatePct === 'number'
    ? `${ca.totals.overallHitRatePct.toFixed(1)}%`
    : 'N/A';
  $('kpiToolShare').textContent = `${r.totals.toolOutputSharePct}%`;
  const bloatTotal = r.bloat.giantToolOutputs.length + r.bloat.repeatedFileReads.length;
  $('kpiBloatCount').textContent = String(bloatTotal);
  const cacheCliffCount = ca?.hasUsageData ? (ca.summary?.cliffCount || 0) : r.bloat.cliffs.length;
  const kpiCliffEl = $('kpiCliffCount');
  kpiCliffEl.textContent = String(cacheCliffCount);
  kpiCliffEl.className = `kpi-value mono${ca?.hasUsageData && cacheCliffCount > 0 ? ' danger-text' : ''}`;

  // Tab counts
  $('tabCountBloat').textContent = String(r.bloat.giantToolOutputs.length);
  $('tabCountCache').textContent = String(ca?.summary?.cliffCount ?? 0);
  const subTabCount = $('tabCountSubagents');
  if (subTabCount) subTabCount.textContent = String(subTree?.subagentCount ?? 0);
  $('tabCountRepeated').textContent = String(r.bloat.repeatedFileReads.length);
  $('tabCountAll').textContent = String(r.events.length);

  // Capability notice (e.g., Kiki append-only event log)
  const capBox = $('capabilityNotice');
  const forkBtn = $('forkBtn');
  if (!r.capabilities.forkTrim) {
    capBox.textContent = r.capabilities.trimDisabledReason || 'Fork trim disabled for this agent format.';
    capBox.classList.remove('hidden');
    forkBtn.disabled = true;
    forkBtn.textContent = 'Fork Trim Disabled (Read-Only Log)';
  } else {
    capBox.classList.add('hidden');
    forkBtn.disabled = false;
    forkBtn.textContent = state.isDemo ? 'Simulate Clean Fork (Demo)' : 'Fork Clean Session';
  }

  renderFlameBar();
  renderBreakdown();
  renderTargetList();
  renderBudget();
}

function renderFlameBar() {
  const r = state.report;
  const bar = $('flameBar');
  const cliffLayer = $('flameCliffs');
  const tooltip = $('flameTooltip');
  bar.innerHTML = '';
  cliffLayer.innerHTML = '';

  const timeline = r.timeline || [];
  const total = Math.max(1, r.totals.tokens);
  let cumulative = 0;
  const eventPosMap = new Map();

  for (const seg of timeline) {
    const startPct = (cumulative / total) * 100;
    cumulative += seg.tokens;
    eventPosMap.set(seg.eventIndex, startPct);

    const el = document.createElement('div');
    const isGiant = seg.flags.includes('giant_tool_output');
    const isRep = seg.flags.includes('repeated_read');
    const classes = ['flame-seg', `kind-${seg.kind}`];
    if (isRep) classes.push('flag-repeated');
    if (isGiant) classes.push('flag-giant');
    if (state.selectedIds.has(seg.id)) classes.push('is-selected');
    el.className = classes.join(' ');
    el.style.flexGrow = String(Math.max(1, seg.tokens));
    el.dataset.id = seg.id;

    el.addEventListener('mouseenter', (e) => {
      const tag = isGiant ? 'Giant Tool Output' : (isRep ? 'Repeated Read' : seg.kind.replace('_', ' '));
      tooltip.innerHTML = `
        <div class="flame-tooltip-top">
          <span>${escapeHtml(seg.toolName || tag)} · ${escapeHtml(seg.id)}</span>
          <span>${formatTokens(seg.tokens)}t (${seg.sharePct}%)</span>
        </div>
        <div class="flame-tooltip-preview">${escapeHtml(seg.preview)}</div>
      `;
      tooltip.classList.remove('hidden');
      positionTooltip(e, tooltip);
    });

    el.addEventListener('mousemove', (e) => positionTooltip(e, tooltip));
    el.addEventListener('mouseleave', () => tooltip.classList.add('hidden'));
    el.addEventListener('click', () => jumpToEvent(seg));

    bar.appendChild(el);
  }

  // Render vertical Compaction Cliff markers
  for (const cliff of r.bloat.cliffs) {
    const pos = eventPosMap.get(cliff.eventIndex);
    if (pos === undefined) continue;
    const marker = document.createElement('div');
    marker.className = 'cliff-marker';
    marker.style.left = `${Math.min(97, Math.max(1, pos))}%`;
    const tag = cliff.kind === 'token_spike' ? 'Spike' : 'Compaction';
    marker.innerHTML = `<span class="cliff-label">${tag}</span>`;
    cliffLayer.appendChild(marker);
  }
}

function positionTooltip(e, tooltip) {
  const stageRect = $('flameBar').parentElement.getBoundingClientRect();
  let left = e.clientX - stageRect.left + 12;
  const maxLeft = stageRect.width - tooltip.offsetWidth - 12;
  if (left > maxLeft) left = Math.max(8, e.clientX - stageRect.left - tooltip.offsetWidth - 12);
  tooltip.style.left = `${left}px`;
  tooltip.style.top = `${e.clientY - stageRect.top - tooltip.offsetHeight - 10}px`;
}

function jumpToEvent(seg) {
  state.highlightedId = seg.id;
  if (seg.flags.includes('giant_tool_output')) {
    setActiveTab('bloat');
  } else if (seg.flags.includes('repeated_read')) {
    setActiveTab('repeated');
  } else {
    setActiveTab('all');
  }
  requestAnimationFrame(() => {
    const row = document.querySelector(`[data-row-id="${CSS.escape(seg.id)}"]`);
    if (row) row.scrollIntoView({ behavior: 'smooth', block: 'center' });
  });
}

function renderBreakdown() {
  const r = state.report;
  const items = [
    { key: 'tool_output', label: 'Tool Outputs', color: 'var(--seg-tool-out)' },
    { key: 'assistant', label: 'Assistant', color: 'var(--seg-assistant)' },
    { key: 'user', label: 'User', color: 'var(--seg-user)' },
    { key: 'thinking', label: 'Thinking', color: 'var(--seg-thinking)' },
    { key: 'tool_call', label: 'Tool Calls', color: 'var(--seg-tool-call)' },
    { key: 'system', label: 'System', color: 'var(--seg-system)' }
  ];
  const total = Math.max(1, r.totals.tokens);
  $('breakdownStrip').innerHTML = items
    .map((it) => {
      const b = r.breakdown[it.key] || { tokens: 0, count: 0 };
      const pct = ((b.tokens / total) * 100).toFixed(1);
      return `
        <span class="legend-item">
          <span class="legend-swatch" style="background:${it.color}"></span>
          <span>${it.label}</span>
          <span class="legend-val mono">${formatTokens(b.tokens)}t</span>
          <span class="mono-muted">${pct}%</span>
        </span>
      `;
    })
    .join('') + `
      <span class="legend-item" style="margin-left:auto">
        <span class="legend-swatch" style="background:var(--danger)"></span>
        <span>&gt;${formatTokens(r.thresholds.giantToolOutput)}t Bloat</span>
        <span class="legend-swatch" style="background:var(--warn);margin-left:8px"></span>
        <span>Repeated Read</span>
      </span>
    `;
}

function formatGapSec(sec) {
  if (sec === null || sec === undefined || !Number.isFinite(sec)) return '-';
  if (sec < 60) return `${Math.round(sec)}s`;
  if (sec < 3600) return `${(sec / 60).toFixed(1)}m`;
  return `${(sec / 3600).toFixed(1)}h`;
}

function shortCliffTag(cause) {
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

function cliffBadgeClass(cause) {
  if (cause === 'UNEXPLAINED_PREFIX_BREAK' || cause === 'MODEL_SWITCH' || cause === 'TTL_SILENT_DOWNGRADE_1H_TO_5M') {
    return 'badge-danger';
  }
  if (cause === 'TTL_GAP_5M' || cause === 'TTL_GAP_1H') return 'badge-warn';
  return 'badge-neutral';
}

function formatUsdCompact(val) {
  if (typeof val !== 'number' || !Number.isFinite(val)) return 'N/A';
  return val < 0.01 ? `$${val.toFixed(4)}` : `$${val.toFixed(2)}`;
}

function renderCacheView(list) {
  const ca = state.report?.cacheAutopsy;
  if (!ca || !ca.hasUsageData) {
    list.innerHTML = '<div class="empty-list">No per-turn prompt-cache usage records found in this session log.</div>';
    return;
  }

  const turns = ca.turns || [];
  const cliffs = ca.cliffs || [];
  const usdText = typeof ca.summary?.totalEstimatedExtraUsd === 'number'
    ? `~$${ca.summary.totalEstimatedExtraUsd < 0.01 ? ca.summary.totalEstimatedExtraUsd.toFixed(4) : ca.summary.totalEstimatedExtraUsd.toFixed(2)}`
    : 'N/A';

  // Build responsive SVG hit-rate polyline
  const W = 720;
  const H = 176;
  const padL = 40;
  const padR = 18;
  const padT = 26;
  const padB = 26;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;
  const n = turns.length;
  const xAt = (i) => (n === 1 ? padL + plotW / 2 : padL + (i / (n - 1)) * plotW);
  const yAt = (pct) => padT + plotH - (Math.max(0, Math.min(100, pct)) / 100) * plotH;

  const pts = turns.map((t, i) => ({
    x: Number(xAt(i).toFixed(1)),
    y: Number(yAt(t.hitRatePct).toFixed(1)),
    t
  }));
  const polyPoints = pts.map((p) => `${p.x},${p.y}`).join(' ');
  const areaPoints = `${pts[0].x},${padT + plotH} ${polyPoints} ${pts[pts.length - 1].x},${padT + plotH}`;

  const gridSvg = [0, 50, 100].map((v) => {
    const y = yAt(v).toFixed(1);
    return `
      <line x1="${padL}" y1="${y}" x2="${W - padR}" y2="${y}" stroke="var(--border)" stroke-width="1" stroke-dasharray="${v === 0 ? '' : '3 4'}" />
      <text x="${padL - 8}" y="${Number(y) + 3.5}" text-anchor="end" font-size="10" fill="var(--ink-muted)" font-family="var(--font-mono)">${v}%</text>`;
  }).join('');

  const tickStep = Math.max(1, Math.ceil(n / 10));
  const xTicksSvg = pts
    .filter((_p, i) => i === 0 || i === n - 1 || i % tickStep === 0)
    .map((p) => `<text x="${p.x}" y="${H - 6}" text-anchor="middle" font-size="10" fill="var(--ink-muted)" font-family="var(--font-mono)">T${p.t.turnIndex}</text>`)
    .join('');

  let prevLabelX = -100;
  const markersSvg = pts
    .filter((p) => p.t.isCliff)
    .map((p, idx) => {
      let labelY = padT - 9;
      if (Math.abs(p.x - prevLabelX) < 70) labelY = idx % 2 === 0 ? padT - 9 : padT + 13;
      prevLabelX = p.x;
      const anchor = p.x > W - 70 ? 'end' : (p.x < padL + 50 ? 'start' : 'middle');
      return `
        <line x1="${p.x}" y1="${padT}" x2="${p.x}" y2="${padT + plotH}" stroke="var(--danger)" stroke-width="1.25" stroke-dasharray="3 3" opacity="0.85" />
        <text x="${p.x}" y="${labelY}" text-anchor="${anchor}" font-size="10" font-weight="600" fill="var(--danger)">${escapeHtml(shortCliffTag(p.t.cliffCause))}</text>`;
    }).join('');

  const dotsSvg = pts.map((p, idx) => {
    if (p.t.isCliff) {
      return `<circle class="cache-dot" data-turn-idx="${idx}" cx="${p.x}" cy="${p.y}" r="5" fill="var(--surface)" stroke="var(--danger)" stroke-width="2.2" />`;
    }
    const r = n > 40 ? 2.4 : 3.4;
    return `<circle class="cache-dot" data-turn-idx="${idx}" cx="${p.x}" cy="${p.y}" r="${r}" fill="var(--accent)" />`;
  }).join('');

  const cliffRows = cliffs.length === 0
    ? '<div class="empty-list">No prompt-cache cliffs detected across this session.</div>'
    : `<div class="cache-cliff-list">${cliffs.map((c) => {
        const usd = typeof c.estimatedExtraUsd === 'number'
          ? `~$${c.estimatedExtraUsd < 0.01 ? c.estimatedExtraUsd.toFixed(4) : c.estimatedExtraUsd.toFixed(2)} ref`
          : 'ref rate n/a';
        const gapPart = c.gapSec !== null ? ` · gap ${formatGapSec(c.gapSec)}` : '';
        return `
          <div class="cache-cliff-row">
            <div class="cliff-turn-tag mono">T${c.turnIndex}${c.lineNumber ? ` · L${c.lineNumber}` : ''}</div>
            <div class="cliff-main">
              <div class="cliff-top">
                <span class="badge ${cliffBadgeClass(c.cause)}">${escapeHtml(c.causeLabel || c.cause)}</span>
                <span class="mono">${c.prevHitRatePct.toFixed(1)}% &rarr; ${c.hitRatePct.toFixed(1)}%</span>
                <span class="mono-muted">(-${c.dropPctPoints.toFixed(1)}pp${escapeHtml(gapPart)})</span>
              </div>
              <div class="cliff-evidence">${escapeHtml(c.evidence)}</div>
            </div>
            <div class="cliff-right">
              <div class="cliff-extra mono">+${formatTokens(c.extraUncachedTokens)}t</div>
              <div class="cliff-usd mono">${escapeHtml(usd)}</div>
            </div>
          </div>`;
      }).join('')}</div>`;

  const dualTtl = ca.dualTtl;
  const dualTtlHtml = dualTtl && dualTtl.hasDualTtlData
    ? `<div class="dual-ttl-strip">
        <div class="dual-ttl-metrics">
          <span><span class="cache-stat-label">5m Writes</span> <strong class="mono">${formatTokens(dualTtl.total5mWriteTokens || 0)}t</strong>${dualTtl.estimated5mWriteCostUsd !== null ? ` <span class="mono-muted">(${escapeHtml(formatUsdCompact(dualTtl.estimated5mWriteCostUsd))})</span>` : ''}</span>
          <span><span class="cache-stat-label">1h Writes</span> <strong class="mono">${formatTokens(dualTtl.total1hWriteTokens || 0)}t</strong>${dualTtl.estimated1hWriteCostUsd !== null ? ` <span class="mono-muted">(${escapeHtml(formatUsdCompact(dualTtl.estimated1hWriteCostUsd))})</span>` : ''}</span>
          ${dualTtl.estimated1hPremiumVs5mUsd !== null && dualTtl.total1hWriteTokens > 0 ? `<span><span class="cache-stat-label">1h Premium</span> <strong class="mono">${escapeHtml(formatUsdCompact(dualTtl.estimated1hPremiumVs5mUsd))}</strong></span>` : ''}
        </div>
        <div>
          ${dualTtl.downgradeCount > 0
            ? `<span class="badge badge-danger">1h &rarr; 5m Silent Downgrade &times;${escapeHtml(dualTtl.downgradeCount)}${dualTtl.estimatedDowngradeWasteUsd !== null ? ` · ~${escapeHtml(formatUsdCompact(dualTtl.estimatedDowngradeWasteUsd))} waste` : ''}</span>`
            : '<span class="badge badge-neutral">No 1h &rarr; 5m Downgrade</span>'}
        </div>
      </div>`
    : '';

  list.innerHTML = `
    <div class="cache-view">
      <div class="cache-summary-bar">
        <div class="cache-stat-group">
          <div class="cache-stat">
            <span class="cache-stat-label">Overall Hit</span>
            <span class="cache-stat-val mono accent-text">${ca.totals.overallHitRatePct !== null ? `${ca.totals.overallHitRatePct.toFixed(1)}%` : 'N/A'}</span>
          </div>
          <div class="cache-stat">
            <span class="cache-stat-label">Cache Read</span>
            <span class="cache-stat-val mono">${formatTokens(ca.totals.cacheRead)}t</span>
          </div>
          <div class="cache-stat">
            <span class="cache-stat-label">Cache Creation</span>
            <span class="cache-stat-val mono">${formatTokens(ca.totals.cacheCreation)}t</span>
          </div>
          <div class="cache-stat">
            <span class="cache-stat-label">Uncached</span>
            <span class="cache-stat-val mono">${formatTokens(ca.totals.uncachedInput)}t</span>
          </div>
        </div>
        <div class="cache-stat" style="text-align:right">
          <span class="cache-stat-label">Cliff Reprocess</span>
          <span class="cache-stat-val mono ${cliffs.length > 0 ? 'danger-text' : ''}">${formatTokens(ca.summary.totalExtraTokens)}t · ${escapeHtml(usdText)}</span>
        </div>
      </div>

      ${dualTtlHtml}

      <div class="cache-chart-box" id="cacheChartBox">
        <div class="cache-chart-head">
          <span class="cache-chart-title">Prompt-Cache Hit Rate Timeline (${turns.length} turns)</span>
          <span class="mono-muted">Peak warm prefix: ${formatTokens(ca.totals.peakCacheRead)}t</span>
        </div>
        <svg class="cache-svg" viewBox="0 0 ${W} ${H}" preserveAspectRatio="xMidYMid meet">
          <defs>
            <linearGradient id="uiHitGrad" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stop-color="var(--accent)" stop-opacity="0.18" />
              <stop offset="100%" stop-color="var(--accent)" stop-opacity="0.01" />
            </linearGradient>
          </defs>
          ${gridSvg}
          ${markersSvg}
          ${n > 1 ? `<polygon points="${areaPoints}" fill="url(#uiHitGrad)" />` : ''}
          ${n > 1 ? `<polyline points="${polyPoints}" fill="none" stroke="var(--accent)" stroke-width="2.1" stroke-linejoin="round" stroke-linecap="round" />` : ''}
          ${dotsSvg}
          ${xTicksSvg}
        </svg>
        <div id="cacheTooltip" class="cache-tooltip hidden"></div>
      </div>

      ${cliffRows}
      <div class="cache-footnote">${escapeHtml(ca.summary.granularityNote || '')} ${escapeHtml(ca.summary.pricingNote || '')}</div>
    </div>
  `;

  const box = $('cacheChartBox');
  const tip = $('cacheTooltip');
  if (box && tip) {
    box.querySelectorAll('.cache-dot').forEach((dot) => {
      dot.addEventListener('mouseenter', (e) => {
        const idx = Number(dot.getAttribute('data-turn-idx'));
        const t = turns[idx];
        if (!t) return;
        const ttlTag = t.ttlTier ? ` · TTL ${t.ttlTier}` : '';
        tip.innerHTML = `
          <div class="mono" style="font-weight:700;margin-bottom:3px">Turn ${t.turnIndex} · Hit ${t.hitRatePct.toFixed(1)}%${t.isCliff ? ` · ${escapeHtml(shortCliffTag(t.cliffCause))}` : ''}</div>
          <div class="mono-muted">Read ${formatTokens(t.cacheRead)}t · Create ${formatTokens(t.cacheCreation)}t · Uncached ${formatTokens(t.uncachedInput)}t</div>
          <div class="mono-muted">${escapeHtml(t.model || 'unknown')}${escapeHtml(ttlTag)}${t.gapSec !== null ? ` · gap ${formatGapSec(t.gapSec)}` : ''}</div>
        `;
        tip.classList.remove('hidden');
        const rect = box.getBoundingClientRect();
        let left = e.clientX - rect.left + 12;
        if (left + 260 > rect.width) left = Math.max(8, e.clientX - rect.left - 250);
        tip.style.left = `${left}px`;
        tip.style.top = `${Math.max(8, e.clientY - rect.top - 64)}px`;
      });
      dot.addEventListener('mouseleave', () => tip.classList.add('hidden'));
    });
  }
}

async function loadPreflight(force = false) {
  if (state.preflightLoading) return;
  if (state.preflight && !force) return;
  state.preflightLoading = true;
  if (state.activeTab === 'preflight') {
    $('targetList').innerHTML = '<div class="empty-list">Scanning workspace Turn-0 static context tax…</div>';
  }
  try {
    const q = state.preflightNoHome ? '?noHome=1' : '';
    const data = await apiJson(`/api/preflight${q}`);
    state.preflight = data;
    $('tabCountPreflight').textContent = `${formatTokens(data.totals.estimatedTokens)}t`;
  } catch (err) {
    state.preflight = { error: err.message };
  } finally {
    state.preflightLoading = false;
    if (state.activeTab === 'preflight') renderTargetList();
  }
}

function renderPreflightView(list) {
  if (state.preflightLoading || !state.preflight) {
    list.innerHTML = '<div class="empty-list">Scanning workspace Turn-0 static context tax…</div>';
    if (!state.preflightLoading) loadPreflight(false);
    return;
  }
  if (state.preflight.error) {
    list.innerHTML = `<div class="empty-list">Preflight error: ${escapeHtml(state.preflight.error)}</div>`;
    return;
  }

  const pf = state.preflight;
  const tot = pf.totals;
  const denom = Math.max(1, tot.estimatedTokens);
  const instW = (tot.instructionsTokens / denom) * 100;
  const skillW = (tot.skillsPreloadTokens / denom) * 100;
  const mcpW = (tot.mcpEstimatedTokens / denom) * 100;

  const contribRows = pf.topContributors.length === 0
    ? '<div class="empty-list">No static instruction files, skills, or MCP server configs detected in this scope.</div>'
    : `<div class="preflight-list">${pf.topContributors.map((item) => {
        const cls = item.category === 'mcp' ? 'badge-danger' : (item.category === 'skill' ? 'badge-warn' : 'badge-accent');
        return `
          <div class="preflight-row">
            <div class="preflight-row-left">
              <span class="badge ${cls}">${escapeHtml(item.category)}</span>
              <span class="preflight-label mono">${escapeHtml(item.label)}</span>
              <span class="mono-muted">[${escapeHtml(item.scope)}]</span>
            </div>
            <div class="mono" style="font-weight:700;white-space:nowrap">${formatTokens(item.estimatedTokens)}t <span class="mono-muted">(${item.windowPct}%)</span></div>
          </div>`;
      }).join('')}</div>`;

  const warningsHtml = Array.isArray(pf.warnings) && pf.warnings.length > 0
    ? `<div class="preflight-warnings">
        <div class="preflight-warnings-title">Scan Warnings (${pf.warnings.length})</div>
        ${pf.warnings.map((w) => `
          <div class="preflight-warning-item">
            <span class="badge badge-warn">${escapeHtml(w.code)}</span>
            <span class="mono">${escapeHtml(w.path)}</span>
            <span class="mono-muted">${escapeHtml(w.message)}</span>
          </div>`).join('')}
      </div>`
    : '';

  list.innerHTML = `
    <div class="preflight-view">
      <div class="preflight-toolbar">
        <div class="preflight-scope mono">Workspace: ${escapeHtml(pf.targetDir)}</div>
        <div class="preflight-controls">
          <label class="preflight-toggle">
            <input type="checkbox" id="preflightNoHomeCheck" ${state.preflightNoHome ? 'checked' : ''} />
            <span>Workspace only (--no-home)</span>
          </label>
          <button id="refreshPreflightBtn" class="btn btn-xs btn-subtle" type="button">Refresh</button>
        </div>
      </div>

      <div class="preflight-bar-card">
        <div class="preflight-bar-top">
          <div>
            <span class="cache-stat-label">Estimated Turn-0 Static Context Tax</span>
            <div class="preflight-total mono">${formatTokens(tot.estimatedTokens)}t <span class="mono-muted" style="font-size:13px;font-weight:500">(${tot.windowPct}% of ${Math.round(pf.contextWindow / 1000)}k window)</span></div>
          </div>
          <span class="badge ${tot.windowPct >= 10 ? 'badge-danger' : 'badge-accent'}">${tot.instructionFilesCount} docs · ${tot.skillsCount} skills · ${tot.mcpServersCount} MCP</span>
        </div>
        <div class="preflight-stack-bar">
          ${instW > 0 ? `<div class="pf-seg-inst" style="width:${instW.toFixed(1)}%"></div>` : ''}
          ${skillW > 0 ? `<div class="pf-seg-skills" style="width:${skillW.toFixed(1)}%"></div>` : ''}
          ${mcpW > 0 ? `<div class="pf-seg-mcp" style="width:${mcpW.toFixed(1)}%"></div>` : ''}
        </div>
        <div class="preflight-legend">
          <span><span class="legend-swatch" style="background:var(--accent)"></span>Instructions <strong class="mono">${formatTokens(tot.instructionsTokens)}t</strong></span>
          <span><span class="legend-swatch" style="background:var(--warn)"></span>Skills Preload <strong class="mono">${formatTokens(tot.skillsPreloadTokens)}t</strong></span>
          <span><span class="legend-swatch" style="background:var(--danger)"></span>MCP Schemas <strong class="mono">${formatTokens(tot.mcpEstimatedTokens)}t</strong></span>
        </div>
      </div>

      ${warningsHtml}

      ${contribRows}

      <ul class="preflight-recs">
        ${pf.recommendations.map((rec) => `<li>${escapeHtml(rec)}</li>`).join('')}
      </ul>
      <div class="cache-footnote">${escapeHtml(pf.methodology)}</div>
    </div>
  `;

  $('preflightNoHomeCheck')?.addEventListener('change', (e) => {
    state.preflightNoHome = Boolean(e.target.checked);
    loadPreflight(true);
  });
  $('refreshPreflightBtn')?.addEventListener('click', () => loadPreflight(true));
}

function renderSubagentsView(list) {
  const st = state.report?.subagentTree;
  if (!st || !st.hasSubagents) {
    list.innerHTML = '<div class="empty-list">No sibling subagent logs linked to this session. Claude Code subagents under &lt;sessionId&gt;/subagents/agent-*.jsonl are grouped automatically.</div>';
    return;
  }

  const tot = st.totals;
  const totalTok = Math.max(1, tot.totalTreeTokens || 0);
  const rootPct = Math.max(0, Math.min(100, (tot.rootTokens / totalTok) * 100));
  const subPct = Math.max(0, Math.min(100, (tot.subagentTokens / totalTok) * 100));
  const taxCostText = tot.hiddenSubagentTaxCostPct !== null
    ? `${tot.hiddenSubagentTaxCostPct}% est. ref USD (${formatUsdCompact(tot.subagentCostUsd)} / ${formatUsdCompact(tot.totalTreeCostUsd)})`
    : 'ref pricing partial';

  const alertsHtml = st.alerts.length > 0
    ? `<div class="subagent-alerts">${st.alerts.map((a) => {
        const cls = a.severity === 'high' ? 'badge-danger' : 'badge-warn';
        return `<div class="subagent-alert-row"><span class="badge ${cls}">${escapeHtml(a.code)}</span><span>${escapeHtml(a.message)}</span></div>`;
      }).join('')}</div>`
    : '';

  const root = st.root;
  const rootRow = `
    <div class="subagent-node is-root">
      <div class="subagent-node-head">
        <div class="subagent-node-id">
          <span class="badge badge-accent">Root</span>
          <span class="mono subagent-name">${escapeHtml(state.isDemo ? 'orders-n-plus-one-session' : (root.sessionId || 'parent'))}</span>
          <span class="mono-muted">${escapeHtml(root.model || 'unknown')}</span>
        </div>
        <div class="subagent-node-metrics mono">
          <span>${root.turnCount}t</span>
          <strong>${formatTokens(root.totalTokens)}</strong>
          <span>${root.overallHitRatePct !== null ? `${root.overallHitRatePct}% hit` : 'N/A'}</span>
          <span>${escapeHtml(formatUsdCompact(root.estimatedCostUsd))}</span>
        </div>
      </div>
    </div>`;

  const childRows = st.children.map((child) => {
    const key = String(child.agentId || child.filePath || '');
    const expanded = state.expandedSubagents.has(key);
    const flagsHtml = child.alerts.length > 0
      ? child.alerts.map((code) => `<span class="badge ${code === 'SUBAGENT_MODEL_DRIFT' ? 'badge-danger' : 'badge-warn'}">${escapeHtml(code.replace(/^SUBAGENT_/, ''))}</span>`).join('')
      : '';
    return `
      <div class="subagent-node${expanded ? ' is-expanded' : ''}" data-subagent-key="${escapeHtml(key)}">
        <button class="subagent-node-head subagent-toggle" type="button" aria-expanded="${expanded}">
          <div class="subagent-node-id">
            <span class="tree-caret mono">${expanded ? '−' : '+'}</span>
            <span class="mono subagent-name">${escapeHtml(child.agentId)}</span>
            <span class="mono-muted">${escapeHtml(child.model || 'unknown')}</span>
            ${flagsHtml}
          </div>
          <div class="subagent-node-metrics mono">
            <span>${child.turnCount}t</span>
            <strong>${formatTokens(child.totalTokens)}</strong>
            <span class="${child.overallHitRatePct !== null && child.overallHitRatePct < 25 ? 'danger-text' : ''}">${child.overallHitRatePct !== null ? `${child.overallHitRatePct}% hit` : 'N/A'}</span>
            <span>${escapeHtml(formatUsdCompact(child.estimatedCostUsd))}</span>
          </div>
        </button>
        ${expanded ? `
          <div class="subagent-node-detail mono">
            <span>Cache Read ${formatTokens(child.cacheReadTokens)}t</span>
            <span>Cache Write ${formatTokens(child.cacheCreationTokens)}t</span>
            <span>Uncached ${formatTokens(child.uncachedInputTokens)}t</span>
            <span>Output ${formatTokens(child.outputTokens)}t</span>
            <span>Cliffs ${child.cliffCount}</span>
            ${child.downgradeCount > 0 ? `<span class="danger-text">1h→5m ×${child.downgradeCount}</span>` : ''}
          </div>` : ''}
      </div>`;
  }).join('');

  list.innerHTML = `
    <div class="subagent-view">
      <div class="preflight-bar-card">
        <div class="preflight-bar-top">
          <div>
            <span class="cache-stat-label">Hidden Subagent Tax</span>
            <div class="preflight-total mono">${tot.hiddenSubagentTaxTokensPct}% <span class="mono-muted" style="font-size:13px;font-weight:500">of tree tokens · ${escapeHtml(taxCostText)}</span></div>
          </div>
          <span class="badge ${tot.hiddenSubagentTaxTokensPct >= 35 ? 'badge-danger' : 'badge-accent'}">${st.subagentCount} subagent(s)</span>
        </div>
        <div class="preflight-stack-bar">
          ${rootPct > 0 ? `<div class="pf-seg-inst" style="width:${rootPct.toFixed(1)}%"></div>` : ''}
          ${subPct > 0 ? `<div class="pf-seg-mcp" style="width:${subPct.toFixed(1)}%"></div>` : ''}
        </div>
        <div class="preflight-legend">
          <span><span class="legend-swatch" style="background:var(--accent)"></span>Root Session <strong class="mono">${formatTokens(tot.rootTokens)}t</strong></span>
          <span><span class="legend-swatch" style="background:var(--danger)"></span>Subagents <strong class="mono">${formatTokens(tot.subagentTokens)}t</strong></span>
        </div>
      </div>
      ${alertsHtml}
      <div class="subagent-tree-list">
        ${rootRow}
        ${childRows}
      </div>
      <div class="cache-footnote">Click any subagent row to inspect token cache breakdown. ${escapeHtml(state.report.cacheAutopsy?.summary?.pricingNote || '')}</div>
    </div>
  `;

  list.querySelectorAll('.subagent-toggle').forEach((btn) => {
    btn.addEventListener('click', () => {
      const node = btn.closest('[data-subagent-key]');
      const key = node?.getAttribute('data-subagent-key');
      if (!key) return;
      if (state.expandedSubagents.has(key)) state.expandedSubagents.delete(key);
      else state.expandedSubagents.add(key);
      renderSubagentsView(list);
    });
  });
}

function renderTargetList() {
  const r = state.report;
  const list = $('targetList');
  if (!r) return;

  const quickActions = $('trimQuickActions');
  if (quickActions) {
    quickActions.classList.toggle('hidden', state.activeTab === 'cache' || state.activeTab === 'subagents' || state.activeTab === 'preflight');
  }

  if (state.activeTab === 'cache') {
    renderCacheView(list);
    return;
  }

  if (state.activeTab === 'subagents') {
    renderSubagentsView(list);
    return;
  }

  if (state.activeTab === 'preflight') {
    renderPreflightView(list);
    return;
  }

  const canCheck = r.capabilities.forkTrim;

  if (state.activeTab === 'bloat') {
    const giants = r.bloat.giantToolOutputs;
    if (giants.length === 0) {
      list.innerHTML = `<div class="empty-list">No tool outputs above ${formatTokens(r.thresholds.giantToolOutput)} tokens.</div>`;
      return;
    }
    list.innerHTML = giants.map((g) => renderEventRow({
      id: g.id,
      toolName: g.toolName,
      kind: 'tool_output',
      tokens: g.tokens,
      preview: g.preview,
      lineNumber: g.lineNumber,
      badge: 'Giant Output',
      badgeClass: 'badge-danger',
      trimmable: canCheck && g.trimmable
    })).join('');
  } else if (state.activeTab === 'repeated') {
    const reps = r.bloat.repeatedFileReads;
    if (reps.length === 0) {
      list.innerHTML = '<div class="empty-list">No files read 3 or more times in this session.</div>';
      return;
    }
    list.innerHTML = reps.map((rep) => `
      <div class="repeated-group">
        <div class="repeated-head">
          <div>
            <span class="badge badge-warn">${rep.readCount}x Read</span>
            <span class="repeated-path mono" style="margin-left:8px">${escapeHtml(rep.filePath)}</span>
          </div>
          <span class="mono danger-text">-${formatTokens(rep.wastedTokens)}t wasted</span>
        </div>
        <div class="repeated-occurrences">
          ${rep.occurrences.map((occ) => {
            const checked = state.selectedIds.has(occ.id);
            if (occ.isLatest) {
              return `<span class="occ-chip is-latest" data-row-id="${escapeHtml(occ.id)}">${escapeHtml(occ.id)} · ${formatTokens(occ.tokens)}t · Keep Latest</span>`;
            }
            return `
              <label class="occ-chip" data-row-id="${escapeHtml(occ.id)}">
                <input type="checkbox" class="target-check" data-id="${escapeHtml(occ.id)}" ${checked ? 'checked' : ''} ${canCheck ? '' : 'disabled'} />
                <span>${escapeHtml(occ.id)} · ${formatTokens(occ.tokens)}t</span>
              </label>
            `;
          }).join('')}
        </div>
      </div>
    `).join('');
  } else {
    const slice = r.events.slice(0, 400);
    list.innerHTML = slice.map((ev) => {
      const isGiant = ev.flags.includes('giant_tool_output');
      const isRep = ev.flags.includes('repeated_read');
      const isCliff = ev.kind === 'compaction';
      const badge = isGiant ? 'Giant' : (isRep ? 'Repeated' : (isCliff ? 'Compaction' : ev.kind));
      const badgeClass = isGiant ? 'badge-danger' : (isRep ? 'badge-warn' : (isCliff ? 'badge-accent' : 'badge-neutral'));
      return renderEventRow({
        id: ev.id,
        toolName: ev.toolName || ev.role,
        kind: ev.kind,
        tokens: ev.tokens,
        preview: ev.preview,
        lineNumber: ev.lineNumber,
        badge,
        badgeClass,
        trimmable: canCheck && ev.trimmable
      });
    }).join('');
    if (r.events.length > 400) {
      list.innerHTML += `<div class="empty-list">Showing first 400 of ${r.events.length} events. Switch to Bloat Targets or Repeated Reads for focused trimming.</div>`;
    }
  }

  list.querySelectorAll('input[type="checkbox"][data-id]').forEach((cb) => {
    cb.addEventListener('change', (e) => {
      const id = e.target.dataset.id;
      if (e.target.checked) state.selectedIds.add(id);
      else state.selectedIds.delete(id);
      renderBudget();
      renderFlameBar();
    });
  });
}

function renderEventRow(row) {
  const checked = state.selectedIds.has(row.id);
  const hl = state.highlightedId === row.id ? ' is-highlighted' : '';
  return `
    <div class="target-row${hl}" data-row-id="${escapeHtml(row.id)}">
      <input type="checkbox" class="target-check" data-id="${escapeHtml(row.id)}" ${checked ? 'checked' : ''} ${row.trimmable ? '' : 'disabled'} />
      <div class="target-main">
        <div class="target-top">
          <span class="mono-muted">${escapeHtml(row.id)}</span>
          <span class="target-tool">${escapeHtml(row.toolName)}</span>
          <span class="badge ${row.badgeClass}">${escapeHtml(row.badge)}</span>
        </div>
        <div class="target-preview">${escapeHtml(row.preview)}</div>
      </div>
      <div class="target-metrics">
        <div class="target-tokens mono">${formatTokens(row.tokens)}t</div>
        <div class="target-sub mono">L${row.lineNumber}</div>
      </div>
    </div>
  `;
}

function renderBudget() {
  const r = state.report;
  if (!r) return;
  const before = r.totals.tokens;
  let saved = 0;
  let count = 0;
  for (const ev of r.events) {
    if (!state.selectedIds.has(ev.id)) continue;
    if (!ev.trimmable && r.capabilities.forkTrim) continue;
    saved += Math.max(0, ev.tokens - 25);
    count += 1;
  }
  const after = Math.max(0, before - saved);
  const pct = before > 0 ? ((saved / before) * 100).toFixed(1) : '0.0';
  const afterRatio = before > 0 ? Math.max(2, (after / before) * 100) : 100;

  $('selectedBadge').textContent = `${count} selected`;
  $('budgetBefore').textContent = `${formatTokens(before)}t`;
  $('budgetAfter').textContent = `${formatTokens(after)}t`;
  $('budgetDelta').textContent = `-${pct}%`;
  $('meterAfterFill').style.width = `${afterRatio}%`;
  $('budgetSavingsNote').textContent = count > 0
    ? `Reclaims ${formatTokens(saved)} tokens across ${count} folded item(s). Original log stays untouched.`
    : 'Select bloat targets to preview surgical recovery.';
}

function setActiveTab(tab) {
  state.activeTab = tab;
  document.querySelectorAll('.tab-btn').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.tab === tab);
  });
  renderTargetList();
}

function showReceipt(message, isError = false) {
  const box = $('receiptBox');
  box.textContent = String(message || '');
  box.classList.toggle('is-error', isError);
  box.classList.remove('hidden');
}

function showReceiptDetails(title, lines, isError = false) {
  const box = $('receiptBox');
  box.replaceChildren();
  const strong = document.createElement('strong');
  strong.textContent = String(title || '');
  box.appendChild(strong);

  for (const line of lines) {
    box.appendChild(document.createElement('br'));
    if (line && typeof line === 'object' && line.mono) {
      if (line.prefix) box.appendChild(document.createTextNode(String(line.prefix)));
      const span = document.createElement('span');
      span.className = 'mono';
      span.textContent = String(line.text || '');
      box.appendChild(span);
    } else {
      box.appendChild(document.createTextNode(String(line || '')));
    }
  }

  box.classList.toggle('is-error', isError);
  box.classList.remove('hidden');
}

function hideReceipt() {
  $('receiptBox').classList.add('hidden');
}

/* Actions */
async function handleFork() {
  if (!state.report || !state.report.capabilities.forkTrim) return;
  const ids = [...state.selectedIds];
  if (ids.length === 0) {
    showReceipt('Select at least one trim target before forking.', true);
    return;
  }
  const btn = $('forkBtn');
  btn.disabled = true;
  try {
    const res = await apiJson('/api/fork', {
      method: 'POST',
      body: JSON.stringify({ file: state.activeFile, demo: state.isDemo, ids })
    });
    const prefix = res.demo ? 'Demo simulation complete' : 'Clean fork verified & written';
    showReceiptDetails(prefix, [
      { mono: true, text: res.destPath },
      `Trimmed ${res.trimmedCount} item(s) · Saved ${formatTokens(res.simulation.savedTokens)}t (-${res.simulation.savedPct}%)`
    ]);
    if (!res.demo) await loadSessions({ preserveReceipt: true });
  } catch (err) {
    showReceipt(err.message, true);
  } finally {
    btn.disabled = !state.report.capabilities.forkTrim;
  }
}

async function handleExportReport() {
  if (!state.report) return;
  const btn = $('exportReportBtn');
  btn.disabled = true;
  try {
    const res = await apiJson('/api/report', {
      method: 'POST',
      body: JSON.stringify({ file: state.activeFile, demo: state.isDemo, anonymize: true })
    });
    const blob = new Blob([res.html], { type: 'text/html;charset=utf-8' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = res.filename || 'ctx-surgeon-autopsy.html';
    a.click();
    URL.revokeObjectURL(a.href);
    showReceiptDetails('Anonymized HTML Autopsy Card exported', [
      { mono: true, text: res.filename },
      `${formatBytes(res.stats.bytes)} · ${res.stats.cliffCount} cache cliff(s) · 100% offline & script-free`
    ]);
  } catch (err) {
    showReceipt(err.message, true);
  } finally {
    btn.disabled = false;
  }
}

async function copyTextSafe(text) {
  if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fallback below
    }
  }
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.setAttribute('readonly', '');
  ta.style.position = 'fixed';
  ta.style.opacity = '0';
  document.body.appendChild(ta);
  ta.select();
  const ok = document.execCommand('copy');
  document.body.removeChild(ta);
  return ok;
}

async function handleCopyIssueMarkdown() {
  if (!state.report) return;
  const btn = $('copyIssueMdBtn');
  btn.disabled = true;
  try {
    const res = await apiJson('/api/report', {
      method: 'POST',
      body: JSON.stringify({ file: state.activeFile, demo: state.isDemo, format: 'md', anonymize: true })
    });
    const copied = await copyTextSafe(res.markdown);
    if (copied) {
      btn.textContent = 'Copied Issue Markdown';
      setTimeout(() => { btn.textContent = 'Copy Issue Markdown'; }, 1600);
    }
    showReceiptDetails(copied ? 'GitHub Issue Markdown copied' : 'Markdown ready (clipboard blocked)', [
      `${formatBytes(res.stats.bytes)} · ${res.stats.cliffCount} cliff(s) · ${res.stats.subagentCount || 0} subagent(s) · anonymized`
    ], !copied);
  } catch (err) {
    showReceipt(err.message, true);
  } finally {
    btn.disabled = false;
  }
}

async function handleArchive() {
  if (!state.report) return;
  try {
    const res = await apiJson('/api/archive', {
      method: 'POST',
      body: JSON.stringify({ file: state.activeFile, demo: state.isDemo })
    });
    const label = res.demo ? 'Demo snapshot target' : 'Permanent archive saved';
    showReceiptDetails(label, [
      { mono: true, text: res.archivePath },
      { mono: true, prefix: 'SHA-256: ', text: `${String(res.sha256).slice(0, 16)}…` }
    ]);
  } catch (err) {
    showReceipt(err.message, true);
  }
}

async function openHandoffDrawer(target = state.handoffTarget) {
  if (!state.report) return;
  state.handoffTarget = target;
  document.querySelectorAll('#handoffTargetTabs .seg-btn').forEach((b) => {
    b.classList.toggle('active', b.dataset.to === target);
  });
  $('drawerBackdrop').classList.remove('hidden');
  $('handoffDrawer').classList.remove('hidden');
  $('handoffPreview').textContent = 'Generating redacted handoff pack…';

  try {
    const res = await apiJson('/api/handoff', {
      method: 'POST',
      body: JSON.stringify({ file: state.activeFile, demo: state.isDemo, to: target })
    });
    state.handoffText = res.content;
    $('handoffPreview').textContent = res.content;
    const redNote = res.stats.redactions > 0 ? ` · ${res.stats.redactions} secrets redacted` : ' · 0 secrets exposed';
    $('handoffStats').textContent = `${formatTokens(res.stats.packTokens)}t (-${res.stats.compressionPct}% vs original)${redNote}`;
  } catch (err) {
    $('handoffPreview').textContent = `Error: ${err.message}`;
  }
}

function closeHandoffDrawer() {
  $('drawerBackdrop').classList.add('hidden');
  $('handoffDrawer').classList.add('hidden');
}

/* Wire events */
function bindEvents() {
  document.querySelectorAll('.topbar .seg-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.agentFilter = btn.dataset.agent;
      state.isDemo = false;
      document.querySelectorAll('.topbar .seg-btn').forEach((b) => {
        const on = b === btn;
        b.classList.toggle('active', on);
        b.setAttribute('aria-selected', String(on));
      });
      loadSessions();
    });
  });

  $('sessionSelect').addEventListener('change', (e) => {
    if (e.target.value === '__demo__') analyzeFile('demo', true);
    else if (e.target.value) analyzeFile(e.target.value, false);
  });

  $('demoBtn').addEventListener('click', () => analyzeFile('demo', true));
  $('emptyDemoBtn').addEventListener('click', () => analyzeFile('demo', true));

  document.querySelectorAll('.tab-btn').forEach((btn) => {
    btn.addEventListener('click', () => setActiveTab(btn.dataset.tab));
  });

  $('selectGiantBtn').addEventListener('click', () => {
    if (!state.report || !state.report.capabilities.forkTrim) return;
    for (const g of state.report.bloat.giantToolOutputs) {
      if (g.trimmable) state.selectedIds.add(g.id);
    }
    renderTargetList();
    renderBudget();
    renderFlameBar();
  });

  $('selectRepeatedBtn').addEventListener('click', () => {
    if (!state.report || !state.report.capabilities.forkTrim) return;
    for (const rep of state.report.bloat.repeatedFileReads) {
      for (const id of rep.redundantEventIds) state.selectedIds.add(id);
    }
    renderTargetList();
    renderBudget();
    renderFlameBar();
  });

  $('clearSelectionBtn').addEventListener('click', () => {
    state.selectedIds.clear();
    renderTargetList();
    renderBudget();
    renderFlameBar();
  });

  $('forkBtn').addEventListener('click', handleFork);
  $('archiveBtn').addEventListener('click', handleArchive);
  $('exportReportBtn').addEventListener('click', handleExportReport);
  $('copyIssueMdBtn')?.addEventListener('click', handleCopyIssueMarkdown);
  $('handoffBtn').addEventListener('click', () => openHandoffDrawer(state.handoffTarget));

  $('closeDrawerBtn').addEventListener('click', closeHandoffDrawer);
  $('drawerBackdrop').addEventListener('click', closeHandoffDrawer);

  document.querySelectorAll('#handoffTargetTabs .seg-btn').forEach((btn) => {
    btn.addEventListener('click', () => openHandoffDrawer(btn.dataset.to));
  });

  $('copyHandoffBtn').addEventListener('click', async () => {
    if (!state.handoffText) return;
    await navigator.clipboard.writeText(state.handoffText);
    const btn = $('copyHandoffBtn');
    btn.textContent = 'Copied';
    setTimeout(() => { btn.textContent = 'Copy Pack'; }, 1400);
  });

  $('downloadHandoffBtn').addEventListener('click', () => {
    if (!state.handoffText) return;
    const blob = new Blob([state.handoffText], { type: 'text/markdown;charset=utf-8' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `handoff-${state.handoffTarget}.md`;
    a.click();
    URL.revokeObjectURL(a.href);
  });
}

initTheme();
bindEvents();
const params = new URLSearchParams(window.location.search);
const initialTab = params.get('tab');
if (initialTab && ['bloat', 'cache', 'subagents', 'repeated', 'all', 'preflight'].includes(initialTab)) {
  state.activeTab = initialTab;
  document.querySelectorAll('.tab-btn').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.tab === initialTab);
  });
}
const metaDemo = document.querySelector('meta[name="ctx-surgeon-demo"]')?.getAttribute('content') === '1';
if (params.get('demo') === '1' || metaDemo) {
  analyzeFile('demo', true).then(() => loadSessions());
} else {
  loadSessions();
}
