import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { analyzeSession, simulateTrim } from '../src/engine/analyzer.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES = path.join(__dirname, 'fixtures');

test('Analyzer detects all 3 bloat classes across Claude, Codex, and Kiki fixtures', async () => {
  for (const [name, expectedFile] of [
    ['claude-sample.jsonl', 'src/orders.ts'],
    ['codex-sample.jsonl', 'src/auth.ts'],
    ['kiki-wire-sample.jsonl', 'src/queue.mjs']
  ]) {
    const report = await analyzeSession(path.join(FIXTURES, name), { giantThreshold: 5000 });

    // 1. Giant Tool Output detected
    assert.ok(report.bloat.giantToolOutputs.length >= 1, `${name}: expected giant tool output`);
    assert.ok(report.bloat.giantToolOutputs[0].tokens > 5000);

    // 2. Repeated File Reads (>=3x) detected with 2 redundant older reads
    assert.equal(report.bloat.repeatedFileReads.length, 1, `${name}: expected 1 repeated file read`);
    const rep = report.bloat.repeatedFileReads[0];
    assert.equal(rep.filePath, expectedFile);
    assert.equal(rep.readCount, 3);
    assert.equal(rep.redundantEventIds.length, 2);
    assert.ok(rep.wastedTokens > 1500);

    // 3. Compaction / Context Cliff detected
    assert.ok(report.bloat.cliffs.length >= 1, `${name}: expected compaction cliff`);

    // Category breakdown sums to total tokens
    const sumBreakdown = Object.values(report.breakdown).reduce((acc, b) => acc + b.tokens, 0);
    assert.equal(sumBreakdown, report.totals.tokens);
    assert.ok(report.timeline.length > 0);
  }
});

test('simulateTrim accurately calculates Before -> After token savings', async () => {
  const report = await analyzeSession(path.join(FIXTURES, 'claude-sample.jsonl'));
  assert.ok(report.recommendedTrimIds.length >= 3);

  const sim = simulateTrim(report, report.recommendedTrimIds);
  assert.equal(sim.beforeTokens, report.totals.tokens);
  assert.ok(sim.afterTokens < sim.beforeTokens);
  assert.ok(sim.savedPct > 60, `expected >60% token recovery, got ${sim.savedPct}%`);
  assert.equal(sim.beforeTokens - sim.afterTokens, sim.savedTokens);
});
