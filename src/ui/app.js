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
  handoffText: ''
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
      select.innerHTML = '<option value="">No local sessions found</option>';
      if (!state.isDemo) {
        $('emptyState').classList.remove('hidden');
        $('studioView').classList.add('hidden');
      }
      return;
    }

    const optionsHtml = [
      ...(state.isDemo ? ['<option value="__demo__">[DEMO] orders-n-plus-one-session.jsonl · 287.5 KB</option>'] : []),
      ...state.sessions.map((s) => {
        const label = `[${s.agent.toUpperCase()}] ${s.title.slice(0, 56)} · ${formatBytes(s.fileSize)}`;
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
  $('metaModel').textContent = [r.meta.model, formatBytes(r.meta.fileSize)].filter(Boolean).join(' · ');

  $('kpiTotal').textContent = `${formatTokens(r.totals.tokens)}t`;
  $('kpiToolShare').textContent = `${r.totals.toolOutputSharePct}%`;
  const bloatTotal = r.bloat.giantToolOutputs.length + r.bloat.repeatedFileReads.length;
  $('kpiBloatCount').textContent = String(bloatTotal);
  $('kpiCliffCount').textContent = String(r.bloat.cliffs.length);
  $('kpiParseMs').textContent = `${r.meta.parseMs}ms`;

  // Tab counts
  $('tabCountBloat').textContent = String(r.bloat.giantToolOutputs.length);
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

function renderTargetList() {
  const r = state.report;
  const list = $('targetList');
  if (!r) return;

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
if (params.get('demo') === '1') {
  analyzeFile('demo', true).then(() => loadSessions());
} else {
  loadSessions();
}
