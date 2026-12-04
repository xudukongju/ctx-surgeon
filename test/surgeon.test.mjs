import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { analyzeSession } from '../src/engine/analyzer.mjs';
import {
  forkCleanSession,
  trimInPlaceWithBackup,
  archiveSnapshot,
  validateJsonlFile
} from '../src/engine/surgeon.mjs';
import { writeTrimmedClaudeSession } from '../src/adapters/claude.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES = path.join(__dirname, 'fixtures');

async function makeTempDir() {
  return fs.promises.mkdtemp(path.join(os.tmpdir(), 'ctx-surgeon-test-'));
}

test('Claude safe fork preserves original bytes, writes valid JSONL, keeps parentUuid chain, and cuts tokens', async () => {
  const tmp = await makeTempDir();
  try {
    const src = path.join(tmp, 'original-claude.jsonl');
    await fs.promises.copyFile(path.join(FIXTURES, 'claude-sample.jsonl'), src);
    const originalBytes = await fs.promises.readFile(src);

    const beforeReport = await analyzeSession(src);
    const res = await forkCleanSession(src, { gt: 5000, dedupeReads: true });

    // Original file is byte-for-byte untouched
    const afterOriginalBytes = await fs.promises.readFile(src);
    assert.ok(originalBytes.equals(afterOriginalBytes), 'original file must not be modified');

    // Fork output is valid JSONL on every line
    assert.equal(res.validated, true);
    const validation = await validateJsonlFile(res.destPath);
    assert.equal(validation.valid, true);

    // Every Claude line has new sessionId and unbroken parentUuid chain
    const lines = (await fs.promises.readFile(res.destPath, 'utf8')).trim().split('\n').map((l) => JSON.parse(l));
    const seenUuids = new Set();
    for (const obj of lines) {
      assert.equal(obj.sessionId, res.newSessionId);
      if (obj.parentUuid !== null) {
        assert.ok(seenUuids.has(obj.parentUuid), `broken parentUuid link: ${obj.parentUuid}`);
      }
      if (obj.uuid) seenUuids.add(obj.uuid);
    }

    // Re-analyzing the fork proves significant real token reduction
    const afterReport = await analyzeSession(res.destPath);
    assert.ok(afterReport.totals.tokens < beforeReport.totals.tokens * 0.4, 'fork tokens should drop dramatically');
    assert.equal(afterReport.bloat.giantToolOutputs.length, 0);
  } finally {
    await fs.promises.rm(tmp, { recursive: true, force: true });
  }
});

test('Claude parentUuid repair bridges dropped intermediate lines cleanly', async () => {
  const tmp = await makeTempDir();
  try {
    const src = path.join(FIXTURES, 'claude-sample.jsonl');
    const dest = path.join(tmp, 'repaired.jsonl');
    // Drop line 4 (u-004) and line 5 (u-005); line 6 (u-006) should re-link its parentUuid to u-003
    await writeTrimmedClaudeSession({
      sourcePath: src,
      destPath: dest,
      targetsById: new Map(),
      newSessionId: '99999999-9999-4999-8999-999999999999',
      dropLineNumbers: new Set([4, 5])
    });

    const lines = (await fs.promises.readFile(dest, 'utf8')).trim().split('\n').map((l) => JSON.parse(l));
    const u006 = lines.find((o) => o.uuid === 'u-006');
    assert.equal(u006.parentUuid, 'u-003');
  } finally {
    await fs.promises.rm(tmp, { recursive: true, force: true });
  }
});

test('Codex fork creates rollout-<ts>-<uuid>.jsonl and --in-place always creates verified .bak backup', async () => {
  const tmp = await makeTempDir();
  try {
    const src = path.join(tmp, 'rollout-2026-05-12T10-00-00-22222222.jsonl');
    await fs.promises.copyFile(path.join(FIXTURES, 'codex-sample.jsonl'), src);
    const originalBytes = await fs.promises.readFile(src);

    // 1. Safe fork
    const forkRes = await forkCleanSession(src, { gt: 5000, dedupeReads: true });
    assert.match(path.basename(forkRes.destPath), /^rollout-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-[0-9a-f-]+\.jsonl$/);
    assert.ok(originalBytes.equals(await fs.promises.readFile(src)));

    const firstForkLine = JSON.parse((await fs.promises.readFile(forkRes.destPath, 'utf8')).split('\n')[0]);
    assert.equal(firstForkLine.payload.id, forkRes.newSessionId);

    const forkedReport = await analyzeSession(forkRes.destPath);
    assert.equal(forkedReport.bloat.giantToolOutputs.length, 0);

    // 2. Explicit --in-place must create verified .bak backup first
    const inPlaceRes = await trimInPlaceWithBackup(src, { gt: 5000 });
    assert.ok(fs.existsSync(inPlaceRes.backupPath), '.bak backup file must exist');
    assert.ok(originalBytes.equals(await fs.promises.readFile(inPlaceRes.backupPath)), '.bak must equal original bytes');

    const validation = await validateJsonlFile(src);
    assert.equal(validation.valid, true);
    const reanalyzed = await analyzeSession(src);
    assert.equal(reanalyzed.bloat.giantToolOutputs.length, 0);
  } finally {
    await fs.promises.rm(tmp, { recursive: true, force: true });
  }
});

test('Kiki wire.jsonl rejects forkTrim and supports archiveSnapshot with SHA-256 manifest', async () => {
  const tmp = await makeTempDir();
  try {
    const kikiFile = path.join(FIXTURES, 'kiki-wire-sample.jsonl');
    await assert.rejects(
      () => forkCleanSession(kikiFile, { gt: 5000 }),
      /event-sourced/i
    );

    const arch = await archiveSnapshot(kikiFile, { archiveDir: tmp });
    assert.ok(fs.existsSync(arch.archivePath));
    assert.ok(fs.existsSync(arch.manifestPath));
    assert.equal(arch.sha256.length, 64);

    const manifest = JSON.parse(await fs.promises.readFile(arch.manifestPath, 'utf8'));
    assert.equal(manifest.agent, 'kiki');
    assert.equal(manifest.sha256, arch.sha256);
  } finally {
    await fs.promises.rm(tmp, { recursive: true, force: true });
  }
});

test('Codex write-back enforces upstream ContentItem schema (input_text/output_text, never text) and rewrites line-5 session_meta', async () => {
  const tmp = await makeTempDir();
  try {
    const src = path.join(tmp, 'rollout-2026-05-12T12-00-00-schema-test.jsonl');
    const longText = 'verbose output line with enough tokens to be trimmable '.repeat(120);
    const records = [
      { type: 'event_msg', timestamp: '2026-05-12T12:00:00.000Z', payload: { type: 'task_started' } },
      { type: 'event_msg', timestamp: '2026-05-12T12:00:01.000Z', payload: { type: 'thread_settings_applied' } },
      { type: 'turn_context', timestamp: '2026-05-12T12:00:02.000Z', payload: { model: 'gpt-5-codex' } },
      { type: 'event_msg', timestamp: '2026-05-12T12:00:03.000Z', payload: { type: 'item_completed' } },
      // Line 5: session_meta well past line 3
      {
        type: 'session_meta',
        timestamp: '2026-05-12T12:00:04.000Z',
        payload: {
          id: '44444444-4444-4444-8444-444444444444',
          session_id: '44444444-4444-4444-8444-444444444444',
          cwd: '/workspace/demo-schema'
        }
      },
      // Line 6: array user message
      {
        type: 'response_item',
        timestamp: '2026-05-12T12:00:05.000Z',
        payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: longText }] }
      },
      // Line 7: array assistant message
      {
        type: 'response_item',
        timestamp: '2026-05-12T12:00:06.000Z',
        payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: longText }] }
      },
      // Line 8: array function_call_output
      {
        type: 'response_item',
        timestamp: '2026-05-12T12:00:07.000Z',
        payload: { type: 'function_call_output', call_id: 'c1', name: 'exec', output: [{ type: 'input_text', text: longText }] }
      },
      // Line 9: array custom_tool_call_output
      {
        type: 'response_item',
        timestamp: '2026-05-12T12:00:08.000Z',
        payload: { type: 'custom_tool_call_output', call_id: 'c2', output: [{ type: 'input_text', text: longText }] }
      },
      // Line 10: array agent_message
      {
        type: 'response_item',
        timestamp: '2026-05-12T12:00:09.000Z',
        payload: { type: 'agent_message', author: 'worker', content: [{ type: 'output_text', text: longText }] }
      }
    ];

    await fs.promises.writeFile(src, records.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');

    const forkRes = await forkCleanSession(src, { ids: ['L6', 'L7', 'L8', 'L9', 'L10'] });
    const outLines = (await fs.promises.readFile(forkRes.destPath, 'utf8')).trim().split('\n').map((l) => JSON.parse(l));

    // Line 5 session_meta rewritten cleanly
    assert.equal(outLines[4].type, 'session_meta');
    assert.equal(outLines[4].payload.id, forkRes.newSessionId);
    assert.equal(outLines[4].payload.session_id, forkRes.newSessionId);

    // Role-accurate ContentItem types and zero illegal type:'text'
    assert.equal(outLines[5].payload.content[0].type, 'input_text');
    assert.equal(outLines[6].payload.content[0].type, 'output_text');
    assert.equal(outLines[7].payload.output[0].type, 'input_text');
    assert.equal(outLines[8].payload.output[0].type, 'input_text');
    assert.equal(outLines[9].payload.content[0].type, 'output_text');

    const rawOut = await fs.promises.readFile(forkRes.destPath, 'utf8');
    assert.doesNotMatch(rawOut, /"type":"text"/, 'Codex write-back must never emit illegal ContentItem type:"text"');
  } finally {
    await fs.promises.rm(tmp, { recursive: true, force: true });
  }
});
