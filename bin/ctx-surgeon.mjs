#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { spawn } from 'node:child_process';
import { discoverSessions } from '../src/discovery.mjs';
import { analyzeSession } from '../src/engine/analyzer.mjs';
import { formatGapDuration, CAUSE_LABELS } from '../src/engine/cache.mjs';
import { scanTurn0Preflight } from '../src/engine/preflight.mjs';
import { generateHtmlReport } from '../src/engine/report.mjs';
import { generateMarkdownReport } from '../src/engine/markdown-report.mjs';
import { summarizeFleet, formatFleetSummaryMarkdown } from '../src/engine/fleet.mjs';
import { forkCleanSession, trimInPlaceWithBackup, archiveSnapshot } from '../src/engine/surgeon.mjs';
import { generateHandoffPack } from '../src/engine/handoff.mjs';
import { startServer } from '../src/server.mjs';
import { buildDemoReport } from '../src/utils/demo.mjs';
import { formatTokens, formatBytes } from '../src/utils/tokens.mjs';

const CLI_VERSION = '0.3.0';

const USE_COLOR = Boolean(process.stdout.isTTY) && !process.env.NO_COLOR;
const c = {
  bold: (s) => (USE_COLOR ? `\x1b[1m${s}\x1b[0m` : s),
  dim: (s) => (USE_COLOR ? `\x1b[2m${s}\x1b[0m` : s),
  teal: (s) => (USE_COLOR ? `\x1b[36m${s}\x1b[0m` : s),
  green: (s) => (USE_COLOR ? `\x1b[32m${s}\x1b[0m` : s),
  red: (s) => (USE_COLOR ? `\x1b[31m${s}\x1b[0m` : s),
  yellow: (s) => (USE_COLOR ? `\x1b[33m${s}\x1b[0m` : s)
};

function printHelp() {
  console.log(`${c.bold('ctx-surgeon')} v${CLI_VERSION} — Local Context X-Ray, Dual-TTL Cache Autopsy, Subagent Tree & Surgical Trimmer

${c.bold('Usage:')}
  ctx-surgeon [ui] [--port 4318] [--dir <path>] [--demo] [--no-open]
  ctx-surgeon scan [--agent claude|codex|kiki] [--dir <path>] [--limit 20] [--sort mtime|size] [--include-subagents] [--json]
  ctx-surgeon inspect <file | --demo> [--gt 5000] [--tree] [--json]
  ctx-surgeon cache <file | --demo> [--json]
  ctx-surgeon preflight [dir] [--json] [--no-home]
  ctx-surgeon report <file | --demo> [--format html|md] [--out <path>] [--no-anonymize]
  ctx-surgeon summary [--days 7|30] [--agent all|claude|codex|kiki] [--dir <path>] [--limit 200] [--json | --md]
  ctx-surgeon trim <file> [--gt 5000] [--dedupe-reads] [--ids <a,b>] [--fork | --in-place] [--out <path>] [--dry-run]
  ctx-surgeon handoff <file> [--to claude|codex|markdown] [--ids <a,b>] [--out <path>]
  ctx-surgeon archive <file> [--dir <backupDir>]

${c.bold('Guarantees:')}
  - 100% local (127.0.0.1 only, zero telemetry, zero API keys, zero runtime dependencies)
  - Safe fork by default; --in-place always creates a verified .bak backup first
  - Shareable HTML and GitHub Issue Markdown reports are anonymized, offline, and script-free by default
  - Kiki wire.jsonl is treated as read-only (X-Ray, Cache Autopsy, Handoff Pack, Report, and Archive supported)
`);
}

function openBrowser(url) {
  const platform = process.platform;
  const cmd = platform === 'darwin' ? 'open' : (platform === 'win32' ? 'cmd' : 'xdg-open');
  const args = platform === 'win32' ? ['/c', 'start', '', url] : [url];
  try {
    const child = spawn(cmd, args, { stdio: 'ignore', detached: true });
    child.unref();
  } catch {
    // Ignore browser launch errors in headless environments
  }
}

function renderBar(ratio, width = 24) {
  const clamped = Math.max(0, Math.min(1, ratio));
  const filled = Math.round(clamped * width);
  return `${'█'.repeat(filled)}${'░'.repeat(width - filled)}`;
}

async function runUi(argv) {
  const { values } = parseArgs({
    args: argv,
    options: {
      port: { type: 'string', short: 'p', default: '4318' },
      dir: { type: 'string' },
      demo: { type: 'boolean', default: false },
      'no-open': { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false }
    }
  });
  if (values.help) return printHelp();

  const srv = await startServer({
    port: Number(values.port) || 4318,
    defaultDir: values.dir,
    extraDirs: values.dir ? [values.dir] : [],
    demo: Boolean(values.demo)
  });

  const openUrl = values.demo ? `${srv.url}/?demo=1` : srv.url;
  console.log(`\n  ${c.bold('ctx-surgeon')} surgical workbench running locally${values.demo ? c.teal(' [demo mode]') : ''}`);
  console.log(`  ${c.teal(openUrl)}  ${c.dim('(loopback 127.0.0.1 only · press Ctrl+C to stop)')}\n`);

  if (!values['no-open']) {
    openBrowser(openUrl);
  }

  const shutdown = async () => {
    await srv.close();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

async function runScan(argv) {
  const { values } = parseArgs({
    args: argv,
    options: {
      agent: { type: 'string', short: 'a', default: 'all' },
      dir: { type: 'string' },
      file: { type: 'string' },
      limit: { type: 'string', short: 'n', default: '20' },
      sort: { type: 'string', default: 'mtime' },
      'include-subagents': { type: 'boolean', default: false },
      json: { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false }
    }
  });
  if (values.help) return printHelp();

  const res = await discoverSessions({
    agent: values.agent,
    dir: values.dir,
    file: values.file,
    limit: Number(values.limit) || 20,
    sort: values.sort,
    includeSubagents: Boolean(values['include-subagents'])
  });

  if (values.json) {
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  console.log(`${c.bold('Local Sessions')} (${res.returned} shown / ${res.totalDiscovered} discovered)\n`);
  if (res.sessions.length === 0) {
    console.log(c.dim('No Claude Code, Codex CLI, or Kiki JSONL sessions found.'));
    return;
  }

  const header = `${'AGENT'.padEnd(8)} ${'SIZE'.padStart(9)}  ${'SUB'.padStart(4)}  ${'UPDATED'.padEnd(16)}  ${'MODEL'.padEnd(20)}  PATH`;
  console.log(c.dim(header));
  for (const s of res.sessions) {
    const updated = new Date(s.mtimeMs).toISOString().slice(0, 16).replace('T', ' ');
    const model = String(s.model || '-').slice(0, 20).padEnd(20);
    const agentTag = s.agent.toUpperCase().padEnd(8);
    const sizeCol = formatBytes(s.fileSize).padStart(9);
    const subCol = s.isSidechain
      ? 'sub'.padStart(4)
      : (s.subagentCount > 0 ? `+${s.subagentCount}`.padStart(4) : '-'.padStart(4));
    console.log(`${c.teal(agentTag)} ${sizeCol}  ${s.subagentCount > 0 ? c.yellow(subCol) : c.dim(subCol)}  ${updated}  ${c.dim(model)}  ${s.filePath}`);
  }
}

function renderSubagentTreeCli(subTree) {
  if (!subTree || !subTree.hasSubagents) {
    console.log(`\n${c.bold('5. Subagent Cost & Cache Tree')}: ${c.dim('No sibling subagent logs detected.')}`);
    return;
  }
  const totals = subTree.totals;
  const taxCost = totals.hiddenSubagentTaxCostPct !== null
    ? ` · ${totals.hiddenSubagentTaxCostPct}% est. ref USD`
    : '';
  console.log(
    `\n${c.bold('5. Subagent Cost & Cache Tree')}: ${c.yellow(`${subTree.subagentCount} subagent(s)`)} · ` +
    `Hidden Subagent Tax: ${c.bold(`${totals.hiddenSubagentTaxTokensPct}%`)} tokens${taxCost}`
  );
  const root = subTree.root;
  const fmtUsd = (v) => (typeof v === 'number' ? `$${v < 0.01 ? v.toFixed(4) : v.toFixed(2)}` : 'n/a');
  const fmtHit = (v) => (v !== null && v !== undefined ? `${v}%` : 'N/A');
  console.log(
    `  ${c.bold('ROOT'.padEnd(24))} ${String(root.model || 'unknown').padEnd(20)} ` +
    `${formatTokens(root.totalTokens).padStart(8)}t  hit=${fmtHit(root.overallHitRatePct).padStart(6)}  ref=${fmtUsd(root.estimatedCostUsd).padStart(8)}`
  );
  for (const child of subTree.children) {
    const flags = child.alerts.length > 0 ? `  ${c.red(`[${child.alerts.join(', ')}]`)}` : '';
    console.log(
      `  ${c.dim('└')} ${String(child.agentId).slice(0, 22).padEnd(22)} ${String(child.model || 'unknown').padEnd(20)} ` +
      `${formatTokens(child.totalTokens).padStart(8)}t  hit=${fmtHit(child.overallHitRatePct).padStart(6)}  ref=${fmtUsd(child.estimatedCostUsd).padStart(8)}${flags}`
    );
  }
  if (subTree.alerts.length > 0) {
    console.log(`\n  ${c.yellow('Alerts:')}`);
    for (const a of subTree.alerts) {
      const badge = a.severity === 'high' ? c.red(`[${a.code}]`) : c.yellow(`[${a.code}]`);
      console.log(`    ${badge} ${a.message}`);
    }
  }
}

async function runInspect(argv) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      gt: { type: 'string', default: '5000' },
      demo: { type: 'boolean', default: false },
      tree: { type: 'boolean', default: false },
      json: { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false }
    }
  });
  if (values.help || (!values.demo && positionals.length === 0)) return printHelp();

  const report = values.demo
    ? await buildDemoReport()
    : await analyzeSession(path.resolve(positionals[0]), { giantThreshold: Number(values.gt) || 5000 });

  if (values.json) {
    // Emit structured report without duplicating full verbose event arrays when huge
    const compact = {
      meta: report.meta,
      capabilities: report.capabilities,
      reportedUsage: report.reportedUsage,
      cacheAutopsy: report.cacheAutopsy,
      subagentTree: report.subagentTree,
      thresholds: report.thresholds,
      totals: report.totals,
      breakdown: report.breakdown,
      bloat: report.bloat,
      recommendedTrimIds: report.recommendedTrimIds,
      modifiedFiles: report.modifiedFiles
    };
    console.log(JSON.stringify(compact, null, 2));
    return;
  }

  console.log(`\n${c.bold('Context X-Ray')}  ${c.teal(report.meta.agent.toUpperCase())}  ${c.dim(report.meta.filePath)}`);
  const bloatMetric = report.capabilities.forkTrim
    ? `Recoverable: ${c.green(`-${formatTokens(report.totals.recommendedSavings)}t (-${report.totals.recommendedSavingsPct}%)`)}`
    : `Detected Bloat: ${c.yellow(`${formatTokens(report.totals.bloatTokens)}t (${report.totals.bloatPct}%)`)}`;

  console.log(
    `Size: ${c.bold(formatBytes(report.meta.fileSize))}  ·  Events: ${report.meta.eventCount}  ·  ` +
    `Context: ${c.bold(formatTokens(report.totals.tokens) + 't')}  ·  ` +
    `${bloatMetric}  ·  ` +
    `${c.dim(`${report.meta.parseMs}ms`)}`
  );

  console.log(`\n${c.bold('Token Breakdown')}`);
  const total = Math.max(1, report.totals.tokens);
  for (const [key, label] of [
    ['tool_output', 'Tool Outputs'],
    ['assistant', 'Assistant'],
    ['user', 'User'],
    ['thinking', 'Thinking'],
    ['tool_call', 'Tool Calls'],
    ['system', 'System']
  ]) {
    const b = report.breakdown[key];
    const ratio = b.tokens / total;
    const pct = (ratio * 100).toFixed(1).padStart(5);
    console.log(`  ${label.padEnd(14)} ${renderBar(ratio)}  ${formatTokens(b.tokens).padStart(7)}t  ${c.dim(`${pct}% (${b.count})`)}`);
  }

  console.log(`\n${c.bold('1. Giant Tool Outputs')} (> ${formatTokens(report.thresholds.giantToolOutput)}t): ${c.red(String(report.bloat.giantToolOutputs.length))}`);
  for (const g of report.bloat.giantToolOutputs.slice(0, 10)) {
    console.log(`  ${c.red(g.id.padEnd(8))} ${formatTokens(g.tokens).padStart(7)}t  ${c.bold(g.toolName.padEnd(18))}  ${c.dim(g.preview.slice(0, 72))}`);
  }

  console.log(`\n${c.bold('2. Repeated File Reads')} (>= 3x): ${c.yellow(String(report.bloat.repeatedFileReads.length))}`);
  for (const rep of report.bloat.repeatedFileReads.slice(0, 10)) {
    console.log(`  ${c.yellow(`${rep.readCount}x`.padEnd(5))} ${c.bold(rep.filePath)}  ${c.dim(`wasted ~${formatTokens(rep.wastedTokens)}t across ${rep.redundantEventIds.length} older read(s)`)}`);
  }

  console.log(`\n${c.bold('3. Compaction & Context Cliffs')}: ${report.bloat.cliffs.length}`);
  for (const cliff of report.bloat.cliffs.slice(0, 8)) {
    const beforeStr = cliff.tokensBefore ? ` before=${formatTokens(cliff.tokensBefore)}t` : '';
    const afterStr = cliff.tokensAfter ? ` after=${formatTokens(cliff.tokensAfter)}t` : '';
    console.log(`  ${c.teal(`L${cliff.lineNumber}`.padEnd(8))} ${cliff.kind.padEnd(20)}${beforeStr}${afterStr}  ${c.dim(cliff.summaryPreview.slice(0, 64))}`);
  }

  const ca = report.cacheAutopsy;
  if (ca && ca.hasUsageData) {
    const hitStr = ca.totals.overallHitRatePct !== null ? `${ca.totals.overallHitRatePct.toFixed(1)}%` : 'N/A';
    const usdStr = ca.summary.totalEstimatedExtraUsd !== null
      ? ` (~$${ca.summary.totalEstimatedExtraUsd.toFixed(4)} est. ref)`
      : '';
    console.log(
      `\n${c.bold('4. Prompt-Cache Autopsy')}: Hit ${c.teal(hitStr)} across ${ca.turnCount} turns · ` +
      `Cliffs: ${ca.summary.cliffCount > 0 ? c.red(String(ca.summary.cliffCount)) : c.green('0')}` +
      `${ca.summary.totalExtraTokens > 0 ? ` (${formatTokens(ca.summary.totalExtraTokens)}t extra${usdStr})` : ''}`
    );
    if (ca.dualTtl?.hasDualTtlData) {
      const dt = ca.dualTtl;
      console.log(
        `  ${c.dim(`Dual-TTL Writes: 5m=${formatTokens(dt.total5mWriteTokens)}t · 1h=${formatTokens(dt.total1hWriteTokens)}t`)}` +
        (dt.downgradeCount > 0 ? `  ${c.red(`1h->5m silent downgrades: ${dt.downgradeCount}`)}` : '')
      );
    }
    for (const cl of ca.cliffs.slice(0, 6)) {
      const gap = cl.gapSec !== null ? ` gap=${formatGapDuration(cl.gapSec)}` : '';
      const usd = cl.estimatedExtraUsd !== null ? ` ~$${cl.estimatedExtraUsd.toFixed(4)}` : '';
      console.log(
        `  ${c.red(`T${cl.turnIndex}`.padEnd(6))} ${cl.cause.padEnd(28)} ` +
        `${cl.prevHitRatePct.toFixed(1)}% -> ${cl.hitRatePct.toFixed(1)}%  ` +
        `+${formatTokens(cl.extraUncachedTokens)}t${usd}${c.dim(gap)}`
      );
    }
  } else {
    console.log(`\n${c.bold('4. Prompt-Cache Autopsy')}: ${c.dim('No per-turn prompt-cache usage records in this log.')}`);
  }

  if (values.tree || report.subagentTree?.hasSubagents) {
    renderSubagentTreeCli(report.subagentTree);
  }

  if (!report.capabilities.forkTrim) {
    console.log(`\n${c.yellow('Note:')} ${report.capabilities.trimDisabledReason}`);
  }
  console.log('');
}

async function runCache(argv) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      demo: { type: 'boolean', default: false },
      json: { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false }
    }
  });
  if (values.help || (!values.demo && positionals.length === 0)) return printHelp();

  const report = values.demo
    ? await buildDemoReport()
    : await analyzeSession(path.resolve(positionals[0]));
  const ca = report.cacheAutopsy;

  if (values.json) {
    console.log(JSON.stringify({ meta: report.meta, cacheAutopsy: ca }, null, 2));
    return;
  }

  console.log(`\n${c.bold('Prompt-Cache Cliff Autopsy')}  ${c.teal(report.meta.agent.toUpperCase())}  ${c.dim(report.meta.filePath)}`);
  if (!ca.hasUsageData) {
    console.log(c.dim('\nNo per-turn prompt-cache usage telemetry found in this session log.\n'));
    return;
  }

  const hitStr = ca.totals.overallHitRatePct !== null ? `${ca.totals.overallHitRatePct.toFixed(1)}%` : 'N/A';
  const usdStr = ca.summary.totalEstimatedExtraUsd !== null
    ? `  ·  Est. Extra Cost: ${c.yellow(`~$${ca.summary.totalEstimatedExtraUsd.toFixed(4)}`)} ${c.dim('(ref list rates)')}`
    : '';

  console.log(
    `Model: ${c.bold(report.meta.model || 'unknown')}  ·  Turns: ${ca.turnCount}  ·  ` +
    `Overall Hit: ${c.teal(hitStr)}  ·  ` +
    `Cliffs: ${ca.summary.cliffCount > 0 ? c.red(String(ca.summary.cliffCount)) : c.green('0')}${usdStr}`
  );
  console.log(
    c.dim(
      `Cache Read: ${formatTokens(ca.totals.cacheRead)}t  ·  Cache Creation: ${formatTokens(ca.totals.cacheCreation)}t  ·  ` +
      `Uncached Input: ${formatTokens(ca.totals.uncachedInput)}t  ·  Peak Cached Prefix: ${formatTokens(ca.totals.peakCacheRead)}t`
    )
  );
  if (ca.dualTtl?.hasDualTtlData) {
    const dt = ca.dualTtl;
    const downgradeStr = dt.downgradeCount > 0
      ? c.red(`1h -> 5m Silent Downgrades: ${dt.downgradeCount}${dt.estimatedDowngradeWasteUsd !== null ? ` (~$${dt.estimatedDowngradeWasteUsd.toFixed(4)} waste)` : ''}`)
      : c.green('1h -> 5m Silent Downgrades: 0');
    console.log(
      `Dual-TTL: 5m=${formatTokens(dt.total5mWriteTokens)}t  ·  1h=${formatTokens(dt.total1hWriteTokens)}t  ·  ${downgradeStr}`
    );
  }

  if (ca.cliffs.length === 0) {
    console.log(`\n${c.green('No prompt-cache cliffs detected.')}\n`);
    return;
  }

  console.log(`\n${c.bold('Detected Cliffs')} ${c.dim('(T# = usage record / model call; gap = wall-clock delta between consecutive usage records)')}`);
  for (const cl of ca.cliffs) {
    const usd = cl.estimatedExtraUsd !== null ? `$${cl.estimatedExtraUsd.toFixed(4)}` : 'n/a';
    const gap = cl.gapSec !== null ? formatGapDuration(cl.gapSec) : '-';
    console.log(
      `  ${c.red(`T${cl.turnIndex}`.padEnd(5))} ${c.bold(cl.cause.padEnd(28))} ` +
      `${`${cl.prevHitRatePct.toFixed(1)}% -> ${cl.hitRatePct.toFixed(1)}%`.padEnd(16)} ` +
      `extra=${formatTokens(cl.extraUncachedTokens).padStart(7)}t  ref=${usd.padStart(8)}  gap=${gap}`
    );
    console.log(`        ${c.dim(cl.evidence)}`);
  }
  console.log(`\n${c.dim(ca.summary.pricingNote)}\n`);
}

async function runPreflight(argv) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      json: { type: 'boolean', default: false },
      'no-home': { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false }
    }
  });
  if (values.help) return printHelp();

  const targetDir = path.resolve(positionals[0] || process.cwd());
  const res = scanTurn0Preflight(targetDir, { includeHome: !values['no-home'] });

  if (values.json) {
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  console.log(`\n${c.bold('Turn-0 Static Context Tax Preflight')}  ${c.dim(res.targetDir)}`);
  console.log(
    `Scope: ${res.includeHome ? 'Workspace + User Home' : 'Workspace Only (--no-home)'}  ·  ` +
    `Est. Turn-0 Tax: ${c.bold(formatTokens(res.totals.estimatedTokens) + 't')} ` +
    `${c.teal(`(${res.totals.windowPct}% of ${Math.round(res.contextWindow / 1000)}k window)`)}`
  );

  console.log(`\n${c.bold('Category Breakdown')}`);
  const denom = Math.max(1, res.totals.estimatedTokens);
  for (const [label, tok, count, extra] of [
    ['Instructions', res.totals.instructionsTokens, `${res.totals.instructionFilesCount} file(s)`, ''],
    ['Skills', res.totals.skillsPreloadTokens, `${res.totals.skillsCount} skill(s)`, res.totals.skillsFullBodyTokens > 0 ? ` (${formatTokens(res.totals.skillsFullBodyTokens)}t full on-demand)` : ''],
    ['MCP Servers', res.totals.mcpEstimatedTokens, `${res.totals.mcpServersCount} server(s)`, ' (heuristic ~600t/server)']
  ]) {
    const ratio = tok / denom;
    console.log(`  ${label.padEnd(14)} ${renderBar(ratio)}  ${formatTokens(tok).padStart(7)}t  ${c.dim(`${count}${extra}`)}`);
  }

  if (res.topContributors.length > 0) {
    console.log(`\n${c.bold('Top Contributors')}`);
    for (const item of res.topContributors) {
      const cat = item.category.toUpperCase().padEnd(12);
      console.log(`  ${c.teal(cat)} ${formatTokens(item.estimatedTokens).padStart(7)}t  ${c.bold(item.label)}  ${c.dim(`[${item.scope}]`)}`);
    }
  }

  if (Array.isArray(res.warnings) && res.warnings.length > 0) {
    console.log(`\n${c.yellow('Warnings')}`);
    for (const w of res.warnings) {
      console.log(`  ${c.yellow(`[${w.code}]`)} ${c.bold(w.path)}  ${c.dim(w.message)}`);
    }
  }

  console.log(`\n${c.bold('Recommendations')}`);
  for (const rec of res.recommendations) {
    console.log(`  - ${rec}`);
  }
  console.log(`\n${c.dim(res.methodology)}\n`);
}

async function runReport(argv) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      demo: { type: 'boolean', default: false },
      format: { type: 'string', short: 'f', default: 'html' },
      out: { type: 'string', short: 'o' },
      'no-anonymize': { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false }
    }
  });
  if (values.help || (!values.demo && positionals.length === 0)) return printHelp();

  const fmt = String(values.format || 'html').toLowerCase();
  if (fmt !== 'html' && fmt !== 'md' && fmt !== 'markdown') {
    throw new Error(`Unsupported report format "${values.format}". Use --format html or --format md.`);
  }

  const report = values.demo
    ? await buildDemoReport()
    : await analyzeSession(path.resolve(positionals[0]));

  const isMd = fmt === 'md' || fmt === 'markdown';
  const result = isMd
    ? generateMarkdownReport(report, { anonymize: !values['no-anonymize'] })
    : generateHtmlReport(report, { anonymize: !values['no-anonymize'] });
  const body = isMd ? result.markdown : result.html;

  if (values.out && values.out !== '-') {
    const outPath = path.resolve(values.out);
    await fs.promises.mkdir(path.dirname(outPath), { recursive: true });
    await fs.promises.writeFile(outPath, body, 'utf8');
    console.log(
      `${c.green(isMd ? 'Autopsy Markdown report written:' : 'Autopsy HTML card written:')} ${outPath} ` +
      `(${formatBytes(result.stats.bytes)}, ${result.stats.anonymized ? 'anonymized' : 'unanonymized'}, ` +
      `${result.stats.cliffCount} cache cliff(s))`
    );
  } else {
    process.stdout.write(body);
  }
}

async function runSummary(argv) {
  const { values } = parseArgs({
    args: argv,
    options: {
      days: { type: 'string', default: '7' },
      agent: { type: 'string', short: 'a', default: 'all' },
      dir: { type: 'string' },
      limit: { type: 'string', short: 'n', default: '200' },
      json: { type: 'boolean', default: false },
      md: { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false }
    }
  });
  if (values.help) return printHelp();

  const summary = await summarizeFleet({
    days: Number(values.days) || 7,
    agent: values.agent,
    dir: values.dir,
    limit: Number(values.limit) || 200
  });

  if (values.json) {
    console.log(JSON.stringify(summary, null, 2));
    return;
  }

  if (values.md) {
    process.stdout.write(formatFleetSummaryMarkdown(summary, { anonymize: true }));
    return;
  }

  const t = summary.totals;
  console.log(`\n${c.bold(`Fleet Audit — Last ${summary.windowDays} Day(s)`)}  ${c.dim(`scope=${summary.agentFilter}`)}`);
  console.log(
    `Sessions: ${c.bold(String(summary.analyzedSessions))} analyzed` +
    `${summary.skippedCount > 0 ? c.dim(` (${summary.skippedCount} skipped)`) : ''}  ·  ` +
    `Claude ${summary.byAgent.claude.sessions} · Codex ${summary.byAgent.codex.sessions} · Kiki ${summary.byAgent.kiki.sessions}`
  );
  console.log(
    `Cache Hit: ${c.teal(t.weightedHitRatePct !== null ? `${t.weightedHitRatePct}%` : 'N/A')} weighted  ·  ` +
    `Cliffs: ${t.cliffCount > 0 ? c.red(String(t.cliffCount)) : c.green('0')} ` +
    `(${formatTokens(t.totalExtraTokens)}t extra${t.totalEstimatedExtraUsd !== null ? `, ~$${t.totalEstimatedExtraUsd.toFixed(2)} ref` : ''})`
  );
  console.log(
    `Dual-TTL 1h->5m Downgrades: ${t.downgradeCount > 0 ? c.red(String(t.downgradeCount)) : c.green('0')}  ·  ` +
    `Subagents: ${c.yellow(String(t.totalSubagentCount))} across ${t.sessionsWithSubagents} session(s) ` +
    `(Hidden Tax: ${c.bold(`${t.hiddenSubagentTaxTokensPct}%`)} tokens)`
  );

  const causeEntries = Object.entries(t.cliffsByCause || {}).sort((a, b) => b[1] - a[1]);
  if (causeEntries.length > 0) {
    console.log(`\n${c.bold('Cache Cliffs by Root Cause')}`);
    for (const [cause, count] of causeEntries) {
      console.log(`  ${String(count).padStart(4)}  ${c.bold(CAUSE_LABELS[cause] || cause)}  ${c.dim(cause)}`);
    }
  }

  if (summary.topProblemSessions.length > 0) {
    console.log(`\n${c.bold('Top Problem Sessions')}`);
    for (const s of summary.topProblemSessions.slice(0, 8)) {
      const hit = s.overallHitRatePct !== null ? `${s.overallHitRatePct}%` : 'N/A';
      const usd = typeof s.estimatedExtraUsd === 'number' ? `~$${s.estimatedExtraUsd.toFixed(2)}` : 'n/a';
      console.log(
        `  ${c.teal(s.agent.toUpperCase().padEnd(7))} ${s.sessionLabel.padEnd(18)} ` +
        `hit=${hit.padStart(6)}  cliffs=${String(s.cliffCount).padStart(2)}  ` +
        `1h->5m=${String(s.downgradeCount).padStart(2)}  sub=${String(s.subagentCount).padStart(2)}  ` +
        `tax=${`${s.hiddenSubagentTaxTokensPct}%`.padStart(5)}  ref=${usd}`
      );
    }
  }
  console.log(`\n${c.dim(summary.pricingNote)}\n`);
}

async function runTrim(argv) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      gt: { type: 'string', default: '5000' },
      'dedupe-reads': { type: 'boolean', default: false },
      ids: { type: 'string' },
      fork: { type: 'boolean', default: false },
      'in-place': { type: 'boolean', default: false },
      out: { type: 'string', short: 'o' },
      'dry-run': { type: 'boolean', default: false },
      json: { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false }
    }
  });
  if (values.help || positionals.length === 0) return printHelp();

  const filePath = path.resolve(positionals[0]);
  const ids = values.ids ? values.ids.split(',').map((s) => s.trim()).filter(Boolean) : undefined;
  const opts = {
    gt: Number(values.gt) || 5000,
    dedupeReads: Boolean(values['dedupe-reads']),
    ids,
    outPath: values.out,
    dryRun: Boolean(values['dry-run'])
  };

  const result = values['in-place']
    ? await trimInPlaceWithBackup(filePath, opts)
    : await forkCleanSession(filePath, opts);

  if (values.json) {
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  const label = result.dryRun ? c.yellow('DRY RUN') : c.green('SURGERY COMPLETE');
  console.log(`\n${label} (${result.mode} · ${result.agent})`);
  console.log(`  Source:  ${result.sourcePath}`);
  console.log(`  Output:  ${result.destPath}`);
  if (result.backupPath) console.log(`  Backup:  ${result.backupPath}`);
  if (result.newSessionId) console.log(`  Session: ${result.newSessionId}`);
  console.log(
    `  Tokens:  ${formatTokens(result.simulation.beforeTokens)}t -> ` +
    `${c.green(formatTokens(result.simulation.afterTokens) + 't')} ` +
    `${c.bold(`(-${result.simulation.savedPct}%, ${result.trimmedCount} trimmed)`)}\n`
  );
}

async function runHandoff(argv) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      to: { type: 'string', default: 'markdown' },
      ids: { type: 'string' },
      out: { type: 'string', short: 'o' },
      help: { type: 'boolean', short: 'h', default: false }
    }
  });
  if (values.help || positionals.length === 0) return printHelp();

  const filePath = path.resolve(positionals[0]);
  const ids = values.ids ? values.ids.split(',').map((s) => s.trim()).filter(Boolean) : undefined;
  const pack = await generateHandoffPack(filePath, { to: values.to, selectedIds: ids });

  if (values.out) {
    const outPath = path.resolve(values.out);
    await fs.promises.mkdir(path.dirname(outPath), { recursive: true });
    await fs.promises.writeFile(outPath, pack.content, 'utf8');
    console.log(
      `${c.green('Handoff written:')} ${outPath} ` +
      `(${formatTokens(pack.stats.packTokens)}t, -${pack.stats.compressionPct}%, ${pack.stats.redactions} secrets redacted)`
    );
  } else {
    process.stdout.write(pack.content);
  }
}

async function runArchive(argv) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      dir: { type: 'string', short: 'd' },
      json: { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false }
    }
  });
  if (values.help || positionals.length === 0) return printHelp();

  const filePath = path.resolve(positionals[0]);
  const result = await archiveSnapshot(filePath, { archiveDir: values.dir });

  if (values.json) {
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  console.log(`\n${c.green('Archive snapshot saved')}`);
  console.log(`  Snapshot: ${result.archivePath}`);
  console.log(`  Manifest: ${result.manifestPath}`);
  console.log(`  Size:     ${formatBytes(result.bytes)}`);
  console.log(`  SHA-256:  ${result.sha256}\n`);
}

async function main() {
  const rawArgs = process.argv.slice(2);
  if (rawArgs.includes('--version') || rawArgs.includes('-v')) {
    console.log(CLI_VERSION);
    return;
  }

  const first = rawArgs[0];
  if (!first || first.startsWith('-')) {
    if (first === '--help' || first === '-h') return printHelp();
    return runUi(rawArgs);
  }

  const sub = first.toLowerCase();
  const rest = rawArgs.slice(1);

  switch (sub) {
    case 'ui':
      return runUi(rest);
    case 'scan':
      return runScan(rest);
    case 'inspect':
      return runInspect(rest);
    case 'cache':
      return runCache(rest);
    case 'preflight':
      return runPreflight(rest);
    case 'report':
      return runReport(rest);
    case 'summary':
      return runSummary(rest);
    case 'trim':
      return runTrim(rest);
    case 'handoff':
      return runHandoff(rest);
    case 'archive':
      return runArchive(rest);
    case 'help':
      return printHelp();
    default:
      console.error(`Unknown command: ${first}\n`);
      printHelp();
      process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(`${c.red('Error:')} ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
});
