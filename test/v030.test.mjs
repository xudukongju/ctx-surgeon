import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import {
  discoverSessions,
  parseSession,
  analyzeSession,
  analyzeCacheCliffs,
  lookupReferencePricing,
  generateHtmlReport,
  generateMarkdownReport,
  buildCacheSparkline,
  summarizeFleet,
  formatFleetSummaryMarkdown,
  forkCleanSession,
  buildDemoReport,
  startServer
} from '../src/index.mjs';
import { resolveClaudeContextWindow } from '../src/adapters/claude.mjs';
import { peekKikiSession, inferKikiSessionIdentity } from '../src/adapters/kiki.mjs';

const execFileAsync = promisify(execFile);
const BIN_PATH = path.resolve('bin/ctx-surgeon.mjs');

async function makeTempDir(prefix = 'ctx-surgeon-v030-') {
  return fs.promises.mkdtemp(path.join(os.tmpdir(), prefix));
}

function httpRequest(port, reqPath, options = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path: reqPath,
      method: options.method || 'GET',
      headers: options.headers || {}
    }, (res) => {
      const chunks = [];
      res.on('data', (d) => chunks.push(d));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch {}
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    req.on('error', reject);
    if (options.body) req.write(options.body);
    req.end();
  });
}

test('M1: Claude streaming chunks sharing message.id produce zero double-counting and extract Dual-TTL + 1M window', async () => {
  const dir = await makeTempDir();
  try {
    const file = path.join(dir, 'stream-dedup.jsonl');
    const lines = [
      {
        type: 'user',
        uuid: 'u1',
        parentUuid: null,
        sessionId: 'sess-dedup-1',
        cwd: '/Users/alice/private-repo',
        timestamp: '2026-06-01T10:00:00.000Z',
        message: { role: 'user', content: 'Inspect large codebase' }
      },
      // 4 streaming chunks with identical message.id — must deduplicate to 1 turn
      ...[100, 250, 400, 620].map((outTok, idx) => ({
        type: 'assistant',
        uuid: `a1-chunk-${idx}`,
        parentUuid: 'u1',
        sessionId: 'sess-dedup-1',
        timestamp: `2026-06-01T10:00:0${idx + 1}.000Z`,
        message: {
          id: 'msg_stream_same_01',
          role: 'assistant',
          model: 'claude-sonnet-4-6',
          content: [{ type: 'text', text: `chunk ${idx}` }],
          usage: {
            input_tokens: 20_000,
            cache_read_input_tokens: 220_000,
            cache_creation_input_tokens: 20_000,
            cache_creation: {
              ephemeral_5m_input_tokens: 0,
              ephemeral_1h_input_tokens: 20_000
            },
            output_tokens: outTok,
            service_tier: 'standard',
            speed: 'fast'
          }
        }
      }))
    ];
    await fs.promises.writeFile(file, lines.map((l) => JSON.stringify(l)).join('\n') + '\n', 'utf8');

    const parsed = await parseSession(file);
    assert.equal(parsed.usageTurns.length, 1);
    assert.equal(parsed.reportedUsage.samples, 1);
    // Strict equality: reportedUsage === sum(usageTurns)
    assert.equal(parsed.reportedUsage.inputTokens, 20_000);
    assert.equal(parsed.reportedUsage.cacheReadTokens, 220_000);
    assert.equal(parsed.reportedUsage.cacheWriteTokens, 20_000);
    assert.equal(parsed.reportedUsage.outputTokens, 620);
    assert.equal(parsed.reportedUsage.lastContextTokens, 260_000);
    // 260k totalInput dynamically activates 1M context window
    assert.equal(parsed.contextWindow, 1_000_000);
    assert.equal(parsed.usageTurns[0].ephemeral1hInputTokens, 20_000);
    assert.equal(parsed.usageTurns[0].ephemeral5mInputTokens, 0);
    assert.equal(parsed.usageTurns[0].serviceTier, 'standard');
    assert.equal(parsed.usageTurns[0].speed, 'fast');

    // Explicit [1m] model suffix also yields 1M window even on small input
    const file1m = path.join(dir, 'model-1m.jsonl');
    await fs.promises.writeFile(file1m, JSON.stringify({
      type: 'assistant',
      uuid: 'a-1m',
      sessionId: 'sess-1m',
      timestamp: '2026-06-01T10:00:00.000Z',
      message: {
        id: 'msg_1m_tag',
        role: 'assistant',
        model: 'claude-sonnet-4-6[1m]',
        content: [{ type: 'text', text: 'ok' }],
        usage: { input_tokens: 1200, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 40 }
      }
    }) + '\n', 'utf8');
    const parsed1m = await parseSession(file1m);
    assert.equal(parsed1m.contextWindow, 1_000_000);
  } finally {
    await fs.promises.rm(dir, { recursive: true, force: true });
  }
});

test('M1: Codex and Kiki deduplicate repeated usage records in reportedUsage', async () => {
  const dir = await makeTempDir();
  try {
    const codexFile = path.join(dir, 'rollout-2026-06-01T10-00-00-dedup.jsonl');
    const codexLines = [
      { type: 'session_meta', timestamp: '2026-06-01T10:00:00.000Z', payload: { id: 'codex-dedup', cwd: '/tmp/proj', model: 'gpt-5.4' } },
      { type: 'token_usage_record', timestamp: '2026-06-01T10:00:05.000Z', payload: { id: 'resp_1', usage: { input_tokens: 10000, cached_input_tokens: 8000, output_tokens: 100 } } },
      { type: 'token_usage_record', timestamp: '2026-06-01T10:00:06.000Z', payload: { id: 'resp_1', usage: { input_tokens: 10000, cached_input_tokens: 8000, output_tokens: 350 } } }
    ];
    await fs.promises.writeFile(codexFile, codexLines.map((l) => JSON.stringify(l)).join('\n') + '\n', 'utf8');
    const codexParsed = await parseSession(codexFile);
    assert.equal(codexParsed.usageTurns.length, 1);
    assert.equal(codexParsed.reportedUsage.outputTokens, 350);
    assert.equal(codexParsed.reportedUsage.cacheReadTokens, 8000);

    const kikiDir = path.join(dir, 'kiki-sess');
    await fs.promises.mkdir(kikiDir, { recursive: true });
    const kikiFile = path.join(kikiDir, 'wire.jsonl');
    const kikiLines = [
      { type: 'metadata', protocol_version: '1.3' },
      { timestamp: 1775000000, message: { type: 'TurnBegin', payload: { user_input: 'Audit' } } },
      { timestamp: 1775000005, message: { type: 'usage.record', requestId: 'req_dup_1', model: 'claude-sonnet-4-6', usage: { inputOther: 2000, inputCacheRead: 9000, inputCacheCreation: 1000, output: 120 } } },
      { timestamp: 1775000006, message: { type: 'usage.record', requestId: 'req_dup_1', model: 'claude-sonnet-4-6', usage: { inputOther: 2000, inputCacheRead: 9000, inputCacheCreation: 1000, output: 480 } } }
    ];
    await fs.promises.writeFile(kikiFile, kikiLines.map((l) => JSON.stringify(l)).join('\n') + '\n', 'utf8');
    const kikiParsed = await parseSession(kikiFile);
    assert.equal(kikiParsed.usageTurns.length, 1);
    assert.equal(kikiParsed.reportedUsage.outputTokens, 480);
    assert.equal(kikiParsed.reportedUsage.cacheReadTokens, 9000);
  } finally {
    await fs.promises.rm(dir, { recursive: true, force: true });
  }
});

test('M3: Dual-TTL 1h -> 5m silent downgrade detection and 2026 pricing table', () => {
  assert.deepEqual(lookupReferencePricing('claude-opus-4-7'), {
    label: 'claude-opus-4.7',
    inputPerM: 5.0,
    cacheReadPerM: 0.5,
    cacheWrite5mPerM: 6.25,
    cacheWrite1hPerM: 10.0,
    cacheWritePerM: 6.25,
    outputPerM: 25.0
  });
  assert.equal(lookupReferencePricing('claude-sonnet-4-6')?.cacheWrite1hPerM, 6.0);
  assert.equal(lookupReferencePricing('claude-haiku-4-5')?.inputPerM, 1.0);
  assert.equal(lookupReferencePricing('gpt-5.4')?.inputPerM, 2.5);
  assert.equal(lookupReferencePricing('gpt-6.2-sol'), null);

  const t0 = Date.UTC(2026, 5, 1, 10, 0, 0);
  const iso = (m) => new Date(t0 + m * 60_000).toISOString();
  const res = analyzeCacheCliffs({
    model: 'claude-sonnet-4-6',
    usageTurns: [
      { turnIndex: 1, timestamp: iso(0), model: 'claude-sonnet-4-6', uncachedInput: 1000, cacheRead: 0, cacheCreation: 50_000, ephemeral5mInputTokens: 0, ephemeral1hInputTokens: 50_000, output: 300 },
      { turnIndex: 2, timestamp: iso(2), model: 'claude-sonnet-4-6', uncachedInput: 1200, cacheRead: 50_000, cacheCreation: 4_000, ephemeral5mInputTokens: 0, ephemeral1hInputTokens: 4_000, output: 350 },
      // 11m gap (< 1h!) yet silently downgraded to 5m ephemeral write with 0 cacheRead
      { turnIndex: 3, timestamp: iso(13), model: 'claude-sonnet-4-6', uncachedInput: 1100, cacheRead: 0, cacheCreation: 55_000, ephemeral5mInputTokens: 55_000, ephemeral1hInputTokens: 0, output: 400 }
    ]
  });

  assert.equal(res.dualTtl.hasDualTtlData, true);
  assert.equal(res.dualTtl.total1hWriteTokens, 54_000);
  assert.equal(res.dualTtl.total5mWriteTokens, 55_000);
  assert.equal(res.dualTtl.downgradeCount, 1);
  assert.equal(res.cliffs.length, 1);
  assert.equal(res.cliffs[0].cause, 'TTL_SILENT_DOWNGRADE_1H_TO_5M');
  assert.equal(res.cliffs[0].ttlEvidence.prior1hTurnIndex, 2);
  assert.equal(res.cliffs[0].ttlEvidence.downgradeTurnIndex, 3);
  assert.ok(res.dualTtl.estimatedDowngradeWasteUsd > 0);
  assert.ok(res.dualTtl.estimated1hPremiumVs5mUsd > 0);
});

test('M2: Subagent discovery grouping, 3 alerts, Hidden Subagent Tax, orphan preservation, and safe fork chain integrity', async () => {
  const dir = await makeTempDir();
  try {
    const parentId = 'parent-sess-001';
    const parentFile = path.join(dir, `${parentId}.jsonl`);
    const subDir = path.join(dir, parentId, 'subagents');
    await fs.promises.mkdir(subDir, { recursive: true });

    const giantLog = 'SQL TRACE ROW '.repeat(2600);
    const parentLines = [
      { type: 'user', uuid: 'p-u1', parentUuid: null, sessionId: parentId, cwd: '/tmp/work', timestamp: '2026-06-01T10:00:00.000Z', message: { role: 'user', content: 'Fix slow query' } },
      { type: 'assistant', uuid: 'p-a1', parentUuid: 'p-u1', sessionId: parentId, timestamp: '2026-06-01T10:01:00.000Z', message: { id: 'p-m1', role: 'assistant', model: 'claude-sonnet-4-6', content: [{ type: 'tool_use', id: 'tc1', name: 'Bash', input: { command: 'npm test' } }], usage: { input_tokens: 2000, cache_read_input_tokens: 20_000, cache_creation_input_tokens: 2000, output_tokens: 300 } } },
      { type: 'user', uuid: 'p-u2', parentUuid: 'p-a1', sessionId: parentId, timestamp: '2026-06-01T10:02:00.000Z', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tc1', content: giantLog }] } },
      { type: 'assistant', uuid: 'p-a2', parentUuid: 'p-u2', sessionId: parentId, timestamp: '2026-06-01T10:03:00.000Z', message: { id: 'p-m2', role: 'assistant', model: 'claude-sonnet-4-6', content: [{ type: 'text', text: 'Done.' }], usage: { input_tokens: 2000, cache_read_input_tokens: 22_000, cache_creation_input_tokens: 1000, output_tokens: 400 } } }
    ];
    await fs.promises.writeFile(parentFile, parentLines.map((l) => JSON.stringify(l)).join('\n') + '\n', 'utf8');

    const writeSub = async (name, model, turns) => {
      const f = path.join(subDir, `${name}.jsonl`);
      const rows = turns.map((u, idx) => ({
        type: 'assistant',
        uuid: `${name}-${idx}`,
        parentUuid: idx === 0 ? null : `${name}-${idx - 1}`,
        sessionId: parentId,
        isSidechain: true,
        agentId: name,
        timestamp: `2026-06-01T10:0${idx + 1}:00.000Z`,
        message: {
          id: `${name}-msg-${idx}`,
          role: 'assistant',
          model,
          content: [{ type: 'text', text: 'sub output' }],
          usage: u
        }
      }));
      await fs.promises.writeFile(f, rows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
    };

    // 1. Model drift (Opus 4.7 while parent is Sonnet 4.6)
    await writeSub('agent-opus', 'claude-opus-4-7', [
      { input_tokens: 5000, cache_read_input_tokens: 30_000, cache_creation_input_tokens: 15_000, output_tokens: 1200 },
      { input_tokens: 4000, cache_read_input_tokens: 45_000, cache_creation_input_tokens: 2_000, output_tokens: 1100 }
    ]);
    // 2. Cold cache (<25% hit, >100k tokens)
    await writeSub('agent-cold', 'claude-sonnet-4-6', [
      { input_tokens: 10_000, cache_read_input_tokens: 2_000, cache_creation_input_tokens: 50_000, output_tokens: 600 },
      { input_tokens: 10_000, cache_read_input_tokens: 3_000, cache_creation_input_tokens: 45_000, output_tokens: 600 }
    ]);
    // 3. Healthy Haiku explore
    await writeSub('agent-haiku', 'claude-haiku-4-5', [
      { input_tokens: 1000, cache_read_input_tokens: 12_000, cache_creation_input_tokens: 1_000, output_tokens: 300 }
    ]);

    // 4. Orphan subagent (no parent session file exists)
    const orphanDir = path.join(dir, 'missing-parent-999', 'subagents');
    await fs.promises.mkdir(orphanDir, { recursive: true });
    await fs.promises.writeFile(path.join(orphanDir, 'agent-orphan.jsonl'), JSON.stringify({
      type: 'assistant',
      uuid: 'orp-1',
      sessionId: 'missing-parent-999',
      isSidechain: true,
      agentId: 'agent-orphan',
      timestamp: '2026-06-01T10:05:00.000Z',
      message: { id: 'orp-m1', role: 'assistant', model: 'claude-haiku-4-5', content: [{ type: 'text', text: 'orphan' }], usage: { input_tokens: 500, output_tokens: 100 } }
    }) + '\n', 'utf8');

    const grouped = await discoverSessions({ dir });
    assert.equal(grouped.sessions.length, 2); // 1 parent + 1 orphan
    const foundParent = grouped.sessions.find((s) => s.sessionId === parentId);
    const foundOrphan = grouped.sessions.find((s) => s.orphanSubagent === true);
    assert.ok(foundParent);
    assert.equal(foundParent.subagentCount, 3);
    assert.equal(foundParent.subagentFiles.length, 3);
    assert.ok(foundOrphan);

    const flat = await discoverSessions({ dir, includeSubagents: true });
    assert.equal(flat.sessions.length, 5); // 1 parent + 3 siblings + 1 orphan

    const report = await analyzeSession(parentFile);
    assert.equal(report.subagentTree.hasSubagents, true);
    assert.equal(report.subagentTree.subagentCount, 3);
    assert.ok(report.subagentTree.totals.hiddenSubagentTaxTokensPct > 35);
    const alertCodes = new Set(report.subagentTree.alerts.map((a) => a.code));
    assert.ok(alertCodes.has('SUBAGENT_MODEL_DRIFT'));
    assert.ok(alertCodes.has('SUBAGENT_COLD_CACHE'));
    assert.ok(alertCodes.has('SUBAGENT_FANOUT_SPIKE'));

    // Fork parent session and verify parentUuid chain remains 100% valid
    const origRaw = await fs.promises.readFile(parentFile, 'utf8');
    const forkRes = await forkCleanSession(parentFile, { gt: 5000 });
    assert.equal(await fs.promises.readFile(parentFile, 'utf8'), origRaw);
    const forkedLines = (await fs.promises.readFile(forkRes.destPath, 'utf8')).trim().split('\n').map((l) => JSON.parse(l));
    const seen = new Set();
    for (const row of forkedLines) {
      if (row.parentUuid !== null && row.parentUuid !== undefined) {
        assert.ok(seen.has(row.parentUuid), `Broken parentUuid link: ${row.parentUuid}`);
      }
      if (row.uuid) seen.add(row.uuid);
    }
  } finally {
    await fs.promises.rm(dir, { recursive: true, force: true });
  }
});

test('M4: Sanitized GitHub Issue Markdown and HTML 0.3.0 reports strip paths, secrets, prose, scripts, and external URLs', async () => {
  const demo = await buildDemoReport();
  const spark = buildCacheSparkline(demo.cacheAutopsy.turns);
  assert.equal(spark.length, 12);

  const md = generateMarkdownReport(demo, { anonymize: true });
  assert.match(md.markdown, /### ctx-surgeon Session Autopsy/);
  assert.match(md.markdown, /Dual-TTL Ephemeral Cache/);
  assert.match(md.markdown, /Subagent Cost & Cache Tree/);
  assert.match(md.markdown, /Hidden Subagent Tax/);
  assert.match(md.markdown, /SUBAGENT_MODEL_DRIFT/);
  assert.doesNotMatch(md.markdown, /<script/i);
  assert.doesNotMatch(md.markdown, /https?:\/\//i);

  const html = generateHtmlReport(demo, { anonymize: true });
  assert.match(html.html, /v0\.3\.0/);
  assert.match(html.html, /Subagent Cost &amp; Cache Tree/);
  assert.match(html.html, /1h → 5m Silent Downgrade/);
  assert.doesNotMatch(html.html, /<script/i);
  assert.doesNotMatch(html.html, /<(?:link|img|iframe|object|embed)\b[^>]+https?:\/\//i);
  assert.doesNotMatch(html.html, /url\(\s*['"]?https?:\/\//i);
  assert.doesNotMatch(html.html.replace(/xmlns="http:\/\/www\.w3\.org\/2000\/svg"/g, ''), /https?:\/\//i);

  // Synthetic sensitive session redaction check
  const dir = await makeTempDir();
  try {
    const sensitiveFile = path.join(dir, 'sensitive-session.jsonl');
    const secret = 'sk-ant-api03-SUPERSECRETKEY1234567890ABCDEF';
    const rawProse = 'CONFIDENTIAL_MERGER_PROJECT_DELTA_DO_NOT_EXPORT';
    const rows = [
      { type: 'user', uuid: 's1', parentUuid: null, sessionId: 'sess-priv-99', cwd: '/Users/alice/secret-client-repo', timestamp: '2026-06-01T10:00:00.000Z', message: { role: 'user', content: `${rawProse} contact alice@secretcorp.io with ${secret}` } },
      { type: 'assistant', uuid: 's2', parentUuid: 's1', sessionId: 'sess-priv-99', timestamp: '2026-06-01T10:01:00.000Z', message: { id: 'sm1', role: 'assistant', model: 'claude-sonnet-4-6', content: [{ type: 'tool_use', id: 'tc1', name: 'Read', input: { file_path: '/Users/alice/secret-client-repo/src/payments.ts' } }], usage: { input_tokens: 1500, cache_read_input_tokens: 0, cache_creation_input_tokens: 10000, output_tokens: 200 } } },
      { type: 'user', uuid: 's3', parentUuid: 's2', sessionId: 'sess-priv-99', timestamp: '2026-06-01T10:02:00.000Z', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tc1', content: `${rawProse} ${secret} ` + 'x'.repeat(28000) }] } }
    ];
    await fs.promises.writeFile(sensitiveFile, rows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
    const rep = await analyzeSession(sensitiveFile);
    const mdPriv = generateMarkdownReport(rep, { anonymize: true }).markdown;
    const htmlPriv = generateHtmlReport(rep, { anonymize: true }).html;

    for (const out of [mdPriv, htmlPriv]) {
      assert.doesNotMatch(out, /\/Users\/alice/);
      assert.doesNotMatch(out, /sk-ant-api03/);
      assert.doesNotMatch(out, /alice@secretcorp\.io/);
      assert.doesNotMatch(out, /CONFIDENTIAL_MERGER_PROJECT_DELTA/);
      assert.doesNotMatch(out, /<script/i);
    }
  } finally {
    await fs.promises.rm(dir, { recursive: true, force: true });
  }
});

test('M5 & M6: Fleet summary, CLI demo/report/summary, and HTTP v0.3.0 API positive & security negative checks', async () => {
  const dir = await makeTempDir();
  try {
    const sessFile = path.join(dir, 'fleet-sess.jsonl');
    const rows = [
      { type: 'user', uuid: 'f1', parentUuid: null, sessionId: 'fleet-1', cwd: '/Users/bob/app', timestamp: new Date().toISOString(), message: { role: 'user', content: 'Run audit' } },
      { type: 'assistant', uuid: 'f2', parentUuid: 'f1', sessionId: 'fleet-1', timestamp: new Date().toISOString(), message: { id: 'fm1', role: 'assistant', model: 'claude-sonnet-4-6', content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 1000, cache_read_input_tokens: 20_000, cache_creation_input_tokens: 4_000, cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 4_000 }, output_tokens: 250 } } }
    ];
    await fs.promises.writeFile(sessFile, rows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');

    const fleet = await summarizeFleet({ dir, days: 7 });
    assert.equal(fleet.analyzedSessions, 1);
    assert.equal(fleet.byAgent.claude.sessions, 1);
    assert.equal(fleet.totals.dualTtlSessions, 1);
    const fleetMd = formatFleetSummaryMarkdown(fleet);
    assert.match(fleetMd, /ctx-surgeon 7-Day Fleet Audit/);
    assert.doesNotMatch(fleetMd, /\/Users\/bob/);

    // CLI checks
    const cliInspect = await execFileAsync(process.execPath, [BIN_PATH, 'inspect', '--demo', '--tree']);
    assert.match(cliInspect.stdout, /TTL_SILENT_DOWNGRADE_1H_TO_5M/);
    assert.match(cliInspect.stdout, /Hidden Subagent Tax/);

    const cliReportMd = await execFileAsync(process.execPath, [BIN_PATH, 'report', '--demo', '--format', 'md']);
    assert.match(cliReportMd.stdout, /### ctx-surgeon Session Autopsy/);
    assert.doesNotMatch(cliReportMd.stdout, /<script/i);

    const cliSummary = await execFileAsync(process.execPath, [BIN_PATH, 'summary', '--dir', dir, '--days', '7', '--json']);
    const parsedSummary = JSON.parse(cliSummary.stdout);
    assert.equal(parsedSummary.analyzedSessions, 1);

    // HTTP server v0.3.0 checks
    const srv = await startServer({ port: 0, defaultDir: dir, homeDir: dir, demo: true });
    try {
      const tokenHeaders = {
        Host: `127.0.0.1:${srv.port}`,
        'X-Ctx-Surgeon-Token': srv.sessionToken
      };

      const indexRes = await httpRequest(srv.port, '/', { headers: { Host: `127.0.0.1:${srv.port}` } });
      assert.equal(indexRes.status, 200);
      assert.match(indexRes.text, /<meta name="ctx-surgeon-demo" content="1" \/>/);

      const healthRes = await httpRequest(srv.port, '/api/health', { headers: tokenHeaders });
      assert.equal(healthRes.status, 200);
      assert.equal(healthRes.json.version, '0.3.0');

      const demoAnalyze = await httpRequest(srv.port, '/api/analyze?demo=1', { headers: tokenHeaders });
      assert.equal(demoAnalyze.status, 200);
      assert.equal(demoAnalyze.json.subagentTree.subagentCount, 3);
      assert.equal(demoAnalyze.json.cacheAutopsy.dualTtl.downgradeCount, 1);

      const mdReportRes = await httpRequest(srv.port, '/api/report', {
        method: 'POST',
        headers: { ...tokenHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify({ demo: true, format: 'md', anonymize: true })
      });
      assert.equal(mdReportRes.status, 200);
      assert.equal(mdReportRes.json.format, 'md');
      assert.match(mdReportRes.json.markdown, /Subagent Cost & Cache Tree/);

      const badFmtRes = await httpRequest(srv.port, '/api/report', {
        method: 'POST',
        headers: { ...tokenHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify({ demo: true, format: 'exe' })
      });
      assert.equal(badFmtRes.status, 400);

      const summaryRes = await httpRequest(srv.port, '/api/summary?days=7', { headers: tokenHeaders });
      assert.equal(summaryRes.status, 200);
      assert.equal(summaryRes.json.analyzedSessions, 1);

      // Security negative: client-controlled dir blocked on /api/summary
      const summaryDirInject = await httpRequest(srv.port, '/api/summary?dir=/tmp', { headers: tokenHeaders });
      assert.equal(summaryDirInject.status, 403);
    } finally {
      await srv.close();
    }
  } finally {
    await fs.promises.rm(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 7. Regression: Kiki two-layer home layout sessionId, subagent grouping & fleet summary
// ---------------------------------------------------------------------------

test('v0.3.0 regression: Kiki two-layer directory layout preserves distinct sessionIds, groups subagents, and attributes Hidden Subagent Tax', async () => {
  const dir = await makeTempDir('ctx-kiki-nested-');
  try {
    const now = Date.now();
    const baseSessions = path.join(dir, 'homes', 'h-demo', 'sessions', 'wd_demo');
    const mainAaaPath = path.join(baseSessions, 'session_aaa', 'agents', 'main', 'wire.jsonl');
    const subAaaPath = path.join(baseSessions, 'session_aaa', 'agents', 'agent-1', 'wire.jsonl');
    const mainBbbPath = path.join(baseSessions, 'session_bbb', 'agents', 'main', 'wire.jsonl');
    const orphanSubPath = path.join(baseSessions, 'session_orphan', 'agents', 'agent-9', 'wire.jsonl');

    for (const p of [mainAaaPath, subAaaPath, mainBbbPath, orphanSubPath]) {
      await fs.promises.mkdir(path.dirname(p), { recursive: true });
    }

    const buildKikiWire = (model, promptText, input, cacheRead, cacheWrite, output, baseTime) => [
      JSON.stringify({ type: 'runtime.set_binding', workspaceId: '/Users/alice/demo', created_at: new Date(baseTime).toISOString() }),
      JSON.stringify({ type: 'profile.bind', modelAlias: model, time: baseTime + 100 }),
      JSON.stringify({ type: 'context.append_message', time: baseTime + 200, message: { role: 'user', content: promptText } }),
      JSON.stringify({
        type: 'usage.record',
        time: baseTime + 1000,
        model,
        usage: {
          input_tokens: input,
          cache_read_input_tokens: cacheRead,
          cache_creation_input_tokens: cacheWrite,
          output_tokens: output
        }
      }),
      JSON.stringify({ type: 'context.append_message', time: baseTime + 1200, message: { role: 'assistant', content: 'Done.' } })
    ].join('\n') + '\n';

    await fs.promises.writeFile(mainAaaPath, buildKikiWire('claude-sonnet-4-6', 'Analyze root A', 10_000, 40_000, 5_000, 800, now - 60_000));
    await fs.promises.writeFile(subAaaPath, buildKikiWire('claude-opus-4-7', 'Deep audit subagent', 30_000, 1_000, 14_000, 1_500, now - 50_000));
    await fs.promises.writeFile(mainBbbPath, buildKikiWire('claude-sonnet-4-6', 'Analyze root B', 8_000, 20_000, 2_000, 400, now - 40_000));
    await fs.promises.writeFile(orphanSubPath, buildKikiWire('claude-haiku-4-5', 'Orphan subagent', 4_000, 1_000, 1_000, 200, now - 30_000));

    // Identity extraction
    assert.deepEqual(inferKikiSessionIdentity(mainAaaPath).sessionId, 'session_aaa');
    assert.equal(inferKikiSessionIdentity(mainAaaPath).isSidechain, false);
    assert.equal(inferKikiSessionIdentity(subAaaPath).sessionId, 'session_aaa:agent-1');
    assert.equal(inferKikiSessionIdentity(subAaaPath).isSidechain, true);
    assert.equal(inferKikiSessionIdentity(subAaaPath).agentId, 'agent-1');
    assert.equal(inferKikiSessionIdentity(subAaaPath).parentSessionId, 'session_aaa');

    // Peek & parse
    const peekMain = await peekKikiSession(mainAaaPath);
    const peekSub = await peekKikiSession(subAaaPath);
    assert.equal(peekMain.sessionId, 'session_aaa');
    assert.equal(peekMain.isSidechain, false);
    assert.equal(peekSub.sessionId, 'session_aaa:agent-1');
    assert.equal(peekSub.isSidechain, true);
    assert.equal(peekSub.parentSessionId, 'session_aaa');

    const parsedSub = await parseSession(subAaaPath, 'kiki');
    assert.equal(parsedSub.sessionId, 'session_aaa:agent-1');
    assert.equal(parsedSub.isSidechain, true);
    assert.equal(parsedSub.agentId, 'agent-1');
    assert.equal(parsedSub.parentSessionId, 'session_aaa');

    // Discovery (default grouped mode) — no 'main' collision, no 'wire' stem cross-linking
    const grouped = await discoverSessions({ dir, agent: 'kiki', limit: 20 });
    const groupedIds = grouped.sessions.map((s) => s.sessionId);
    assert.ok(!groupedIds.includes('main'), 'must never degrade sessionId to "main"');
    assert.ok(!groupedIds.includes('agent-1'), 'must never degrade subagent sessionId to bare "agent-1"');
    assert.equal(new Set(groupedIds).size, groupedIds.length, 'all discovered sessionIds must be unique');
    assert.equal(grouped.sessions.length, 3, '2 main sessions + 1 orphan subagent');

    const entryAaa = grouped.sessions.find((s) => s.sessionId === 'session_aaa');
    const entryBbb = grouped.sessions.find((s) => s.sessionId === 'session_bbb');
    const entryOrphan = grouped.sessions.find((s) => s.sessionId === 'session_orphan:agent-9');
    assert.ok(entryAaa);
    assert.ok(entryBbb);
    assert.ok(entryOrphan);
    assert.equal(entryAaa.subagentCount, 1);
    assert.deepEqual(entryAaa.subagentFiles, [subAaaPath]);
    assert.equal(entryBbb.subagentCount, 0);
    assert.equal(entryOrphan.orphanSubagent, true);

    // Discovery with includeSubagents: true
    const expanded = await discoverSessions({ dir, agent: 'kiki', limit: 20, includeSubagents: true });
    assert.equal(expanded.sessions.length, 4);
    assert.equal(new Set(expanded.sessions.map((s) => s.sessionId)).size, 4);

    // Single-file analyzeSession auto-discovers Kiki sibling subagents
    const reportAaa = await analyzeSession(mainAaaPath);
    assert.equal(reportAaa.meta.sessionId, 'session_aaa');
    assert.equal(reportAaa.subagentTree.hasSubagents, true);
    assert.equal(reportAaa.subagentTree.subagentCount, 1);
    assert.equal(reportAaa.subagentTree.children[0].id, 'agent-1');
    assert.ok(reportAaa.subagentTree.totals.hiddenSubagentTaxTokensPct > 40);
    assert.ok(reportAaa.subagentTree.alerts.some((a) => a.code === 'SUBAGENT_MODEL_DRIFT'));

    // Fleet summary across Kiki sessions
    const fleet = await summarizeFleet({ dir, agent: 'kiki', days: 30 });
    assert.equal(fleet.analyzedSessions, 3);
    assert.equal(fleet.totals.sessionsWithSubagents, 1);
    assert.equal(fleet.totals.totalSubagentCount, 1);
    assert.ok(fleet.totals.hiddenSubagentTaxTokensPct > 40);
    const problemIds = fleet.topProblemSessions.map((s) => s.sessionId);
    assert.equal(new Set(problemIds).size, problemIds.length);
    assert.ok(problemIds.includes('session_aaa'));
    assert.ok(problemIds.includes('session_bbb'));
    assert.ok(!problemIds.includes('main'));
  } finally {
    await fs.promises.rm(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 8. Regression: discovery limit truncation does not silently drop inline sidechains
// ---------------------------------------------------------------------------

test('v0.3.0 regression: grouped discovery retains inline sidechain as orphan when its parent is excluded by limit', async () => {
  const dir = await makeTempDir('ctx-limit-sidechain-');
  try {
    const parentOldPath = path.join(dir, 'parent-old.jsonl');
    const otherPrimary1Path = path.join(dir, 'other-primary-1.jsonl');
    const otherPrimary2Path = path.join(dir, 'other-primary-2.jsonl');
    const sidechainNewPath = path.join(dir, 'sidechain-new.jsonl');

    await fs.promises.writeFile(parentOldPath, [
      JSON.stringify({ type: 'user', sessionId: 'parent-old', timestamp: '2026-12-09T10:00:00Z', message: { role: 'user', content: 'old parent' } })
    ].join('\n') + '\n');
    await fs.promises.writeFile(otherPrimary1Path, [
      JSON.stringify({ type: 'user', sessionId: 'other-primary-1', timestamp: '2026-12-10T10:00:00Z', message: { role: 'user', content: 'other primary 1' } })
    ].join('\n') + '\n');
    await fs.promises.writeFile(otherPrimary2Path, [
      JSON.stringify({ type: 'user', sessionId: 'other-primary-2', timestamp: '2026-12-11T10:00:00Z', message: { role: 'user', content: 'other primary 2' } })
    ].join('\n') + '\n');
    await fs.promises.writeFile(sidechainNewPath, [
      JSON.stringify({
        type: 'user',
        sessionId: 'parent-old',
        isSidechain: true,
        agentId: 'inline-sub-1',
        timestamp: '2026-12-12T10:00:00Z',
        message: { role: 'user', content: 'fresh sidechain whose parent is older than limit' }
      })
    ].join('\n') + '\n');

    // Set deterministic mtimes: sidechainNew > otherPrimary2 > otherPrimary1 > parentOld
    const t0 = new Date('2026-12-09T10:00:00Z');
    const t1 = new Date('2026-12-10T10:00:00Z');
    const t2 = new Date('2026-12-11T10:00:00Z');
    const t3 = new Date('2026-12-12T10:00:00Z');
    await fs.promises.utimes(parentOldPath, t0, t0);
    await fs.promises.utimes(otherPrimary1Path, t1, t1);
    await fs.promises.utimes(otherPrimary2Path, t2, t2);
    await fs.promises.utimes(sidechainNewPath, t3, t3);

    // limit=1: parent-old is excluded by limit even though it exists on disk -> sidechain-new must NOT be dropped
    const resLimit1 = await discoverSessions({ dir, agent: 'claude', limit: 1 });
    assert.equal(resLimit1.sessions.length, 1);
    assert.equal(resLimit1.sessions[0].filePath, sidechainNewPath);
    assert.equal(resLimit1.sessions[0].orphanSubagent, true);

    // limit=2: otherPrimary2 & otherPrimary1 fill limit=2, so parent-old is truncated -> sidechain-new kept as orphan
    const resLimit2 = await discoverSessions({ dir, agent: 'claude', limit: 2 });
    assert.equal(resLimit2.sessions.length, 2);
    const sidechainEntry = resLimit2.sessions.find((s) => s.filePath === sidechainNewPath);
    assert.ok(sidechainEntry, 'inline sidechain must not be silently dropped when parent is past limit');
    assert.equal(sidechainEntry.orphanSubagent, true);

    // limit=3: parent-old IS included -> sidechain-new attaches cleanly to parent-old
    const resLimit3 = await discoverSessions({ dir, agent: 'claude', limit: 3 });
    assert.equal(resLimit3.sessions.length, 3);
    const parentEntry = resLimit3.sessions.find((s) => s.sessionId === 'parent-old');
    assert.ok(parentEntry);
    assert.equal(parentEntry.subagentCount, 1);
    assert.deepEqual(parentEntry.subagentFiles, [sidechainNewPath]);
  } finally {
    await fs.promises.rm(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 9. Regression: 1M context window regex precision (positive & negative)
// ---------------------------------------------------------------------------

test('v0.3.0 regression: 1M context window detection matches explicit 1M tags/usage without false-matching hyphenated model names like gemini-4-1m', async () => {
  // Positive cases
  assert.equal(resolveClaudeContextWindow(['claude-sonnet-4-6[1m]'], 10_000), 1_000_000);
  assert.equal(resolveClaudeContextWindow(['claude-sonnet-4-6-1m-context'], 10_000), 1_000_000);
  assert.equal(resolveClaudeContextWindow(['claude-sonnet-4-6-1000k'], 10_000), 1_000_000);
  assert.equal(resolveClaudeContextWindow(['claude-sonnet-4-6 1m'], 10_000), 1_000_000);
  assert.equal(resolveClaudeContextWindow(['claude-sonnet-4-6'], 260_000), 1_000_000);

  // Negative cases
  assert.equal(resolveClaudeContextWindow(['gemini-4-1m'], 50_000), 200_000);
  assert.equal(resolveClaudeContextWindow(['custom-model-1m-preview'], 50_000), 200_000);
  assert.equal(resolveClaudeContextWindow(['claude-sonnet-4-6'], 199_999), 200_000);

  // Verify Kiki adapter applies the exact same strict 1M rule
  const dir = await makeTempDir('ctx-1m-kiki-');
  try {
    const negPath = path.join(dir, 'session_neg', 'agents', 'main', 'wire.jsonl');
    const posPath = path.join(dir, 'session_pos', 'agents', 'main', 'wire.jsonl');
    await fs.promises.mkdir(path.dirname(negPath), { recursive: true });
    await fs.promises.mkdir(path.dirname(posPath), { recursive: true });

    await fs.promises.writeFile(negPath, [
      JSON.stringify({ type: 'profile.bind', modelAlias: 'gemini-4-1m', time: 1765500000000 }),
      JSON.stringify({ type: 'usage.record', time: 1765500001000, model: 'gemini-4-1m', usage: { input_tokens: 50_000, output_tokens: 500 } })
    ].join('\n') + '\n');

    await fs.promises.writeFile(posPath, [
      JSON.stringify({ type: 'profile.bind', modelAlias: 'claude-sonnet-4-6[1m]', time: 1765500000000 }),
      JSON.stringify({ type: 'usage.record', time: 1765500001000, model: 'claude-sonnet-4-6[1m]', usage: { input_tokens: 50_000, output_tokens: 500 } })
    ].join('\n') + '\n');

    const negParsed = await parseSession(negPath, 'kiki');
    const posParsed = await parseSession(posPath, 'kiki');
    assert.equal(negParsed.contextWindow, 200_000);
    assert.equal(posParsed.contextWindow, 1_000_000);
  } finally {
    await fs.promises.rm(dir, { recursive: true, force: true });
  }
});
